// End-to-end offline test in headless Chromium (Playwright).
// 1. Serves app/ locally, downloads one area through the app's own storage panel (real GSI tiles).
// 2. Stops the server AND switches the browser offline, reloads, and checks every layer at the
//    worked-example point, that contours render at the closest zoom, that the GPS dot moves,
//    and that the storage panel reports the area as fully stored.
// Usage: node test/offline-test.js [areaId] [outDir]
const { chromium } = require('playwright');
const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');

const AREA = process.argv[2] || 'hakuba-central';
const OUT = process.argv[3] || path.join(__dirname, 'out');
const PORT = 8765;
const EX = { lat: 36.697341, lon: 137.806002 }; // worked example drop-in, below Happo One Grat Quad
// A point in each area's 2 km touring ring (photo stops at z17 there): checked for contours and a non-blank photo.
const RING = { 'hakuba-central': { lat: 36.7400, lon: 137.7600, name: 'below Karamatsu-dake' },
               'hakuba-north': { lat: 36.7860, lon: 137.8020, name: 'below Hakuba Norikura-dake' },
               'myoko-kogen': { lat: 36.8890, lon: 138.1180, name: 'below Mt Myoko' } }[AREA];
fs.mkdirSync(OUT, { recursive: true });

let server;
const sleep = ms => new Promise(r => setTimeout(r, ms));
function serve() {
  return spawn('python3', ['-m', 'http.server', String(PORT), '--bind', '127.0.0.1'], { cwd: path.join(__dirname, '..', 'app'), stdio: 'ignore' });
}

(async () => {
  server = serve(); await sleep(1000);
  // Proxy via a Chromium flag (Playwright's proxy option would also force localhost through the proxy).
  const args = process.env.HTTPS_PROXY ? ['--proxy-server=' + process.env.HTTPS_PROXY] : [];
  const browser = await chromium.launch({ args });
  const ctx = await browser.newContext({
    viewport: { width: 390, height: 844 }, deviceScaleFactor: 2,
    geolocation: { latitude: EX.lat, longitude: EX.lon, accuracy: 6 }, permissions: ['geolocation'],
  });
  const page = await ctx.newPage();
  const log = [];
  page.on('console', m => { if (m.type() === 'error') log.push(m.text()); });
  await page.goto(`http://127.0.0.1:${PORT}/`);
  await page.waitForFunction(() => window.__map && window.__map.loaded());
  await page.screenshot({ path: path.join(OUT, '00-first-screen.png') });
  if (await page.isVisible('#intro-ok')) await page.click('#intro-ok');   // the safety screen shows once a day
  await page.evaluate(() => navigator.serviceWorker.ready);

  // ---- download the area via the UI
  await page.click('#btn-storage');
  await page.waitForSelector(`.area[data-id="${AREA}"]`);
  const t0 = Date.now();
  await page.click(`.area[data-id="${AREA}"] [data-act=go]`);
  let last = '';
  for (;;) {
    await sleep(5000);
    const s = await page.textContent(`.area[data-id="${AREA}"] .state`);
    if (s !== last) { console.log(new Date().toISOString().slice(11, 19), s); last = s; }
    if (/Fully stored/.test(s)) break;
    if (/MISSING/.test(s) && !(await page.isVisible('#st-stop'))) { console.log('Download ended with missing tiles, retrying'); await page.click(`.area[data-id="${AREA}"] [data-act=go]`); }
    if (Date.now() - t0 > 90 * 60e3) throw new Error('download timeout');
  }
  console.log(`download took ${((Date.now() - t0) / 60e3).toFixed(1)} min`);
  const usage = await page.evaluate(async () => (await navigator.storage.estimate()).usage);
  console.log('storage usage', (usage / 1e6).toFixed(1), 'MB');
  const bundles = await page.evaluate(async () => { const blocks = (await storedBlocks(true)).size;
    const db = await new Promise(r => { const q = indexedDB.open('skimap-tiles2'); q.onsuccess = () => r(q.result); });
    const { tiles, bytes } = await new Promise(r => { let tiles = 0, bytes = 0; const c = db.transaction('tiles').objectStore('tiles').openCursor();
      c.onsuccess = () => { const cur = c.result; if (!cur) return r({ tiles, bytes }); tiles++; bytes += cur.value.byteLength; cur.continue(); }; });
    db.close(); return { blocks, tiles, mb: +(bytes / 1e6).toFixed(1) }; });
  console.log('bundles', JSON.stringify(bundles));
  await page.click('[data-close=storage]');

  // ---- stale OSM copy (stored by an older build) must be replaced on the next online load
  const osmRefresh = await page.evaluate(async () => {
    const t = await caches.open('files-v2');
    const keys = []; for (const a of MANIFEST.areas) for (const f of a.files || []) if (f.startsWith('data/osm/') && await t.match(BASE + f)) keys.push(BASE + f);   // no keys(): too large on a full store
    for (const u of keys) await t.put(u, new Response('{"type":"FeatureCollection","features":[]}', { headers: { 'Content-Type': 'application/geo+json' } }));
    for (const u of keys) await fetch(u);
    let withAreas = 0; for (const u of keys) { const r = await t.match(u); if ((await r.json()).features.some(f => f.properties.kind === 'ski_area')) withAreas++; }
    return { stored: keys.length, refreshedWithSkiAreas: withAreas };
  });
  // ---- go fully offline: stop the web server and cut the browser's network
  server.kill(); await sleep(500);
  await ctx.setOffline(true);
  const failed = [];
  page.on('response', r => { const u = r.url(); if ((u.includes('cyberjapandata') || u.includes('/data/contours/')) && r.status() >= 500) failed.push(r.status() + ' ' + u); });
  page.on('requestfailed', r => { const u = r.url(); if (u.includes('cyberjapandata') || u.includes('/data/contours/')) failed.push('FAILED ' + u); });
  await page.reload();
  await page.waitForFunction(() => window.__map && window.__map.loaded(), null, { timeout: 30000 });
  if (await page.isVisible('#intro-ok')) await page.click('#intro-ok');   // the safety screen shows once a day
  const results = {};
  // ---- OSM lifts, runs and ski-area outlines must load from storage with no network
  const osm = await page.evaluate(async () => {
    const files = (await (await fetch('data/areas.json')).json()).areas.flatMap(a => a.files || []).filter(f => f.startsWith('data/osm/'));
    const out = { files: files.length, loaded: 0, lifts: 0, runs: 0, skiAreas: 0, statuses: [] };
    const t = await caches.open('files-v2');
    out.inTileStore = 0; for (const f of files) if (await t.match(new URL(f, location.href).href)) out.inTileStore++;
    for (const f of files) { const r = await fetch(f, { cache: 'no-store' }).catch(() => null); out.statuses.push((r ? r.status : 'ERR') + ' ' + f);
      if (r && r.ok) { out.loaded++; const fs = (await r.json()).features; for (const x of fs) { const k = x.properties.kind; if (k === 'lift') out.lifts++; else if (k === 'run') out.runs++; else if (k === 'ski_area') out.skiAreas++; } } }
    return out;
  });
  for (const mode of ['satellite', 'terrain', 'blend']) {
    await page.evaluate((m) => document.querySelector(`#layerseg [data-layer=${m}]`).click(), mode); // the base-layer switch lives in the layers sheet
    for (const z of [13, 16, 18, 20]) {
      failed.length = 0;
      await page.evaluate(({ lon, lat, z }) => window.__map.jumpTo({ center: [lon, lat], zoom: z }), { ...EX, z });
      await page.waitForFunction(() => window.__map.loaded() && window.__map.areTilesLoaded(), null, { timeout: 30000 }).catch(() => {});
      await sleep(800);
      const r = await page.evaluate(() => {
        const m = window.__map;
        const c = m.queryRenderedFeatures({ layers: ['contour-minor', 'contour-index'] });
        const labels = m.queryRenderedFeatures({ layers: ['contour-label'] });
        return { contourFeatures: c.length, labels: labels.length, eles: [...new Set(c.map(f => f.properties.ele))].sort((a, b) => a - b) };
      });
      results[`${mode}@z${z}`] = { ...r, failedTiles: failed.length };
      await page.screenshot({ path: path.join(OUT, `${mode}-z${z}.png`) });
    }
  }
  // ---- touring ring: contours to the closest zoom on Terrain; then, after a fresh reload (nothing in memory),
  //      the photo jumped to straight past z17, where only the enlarged z17 photo is stored
  if (RING) {
    const look = async (mode, z, tag) => {
      failed.length = 0;
      await page.evaluate((m) => document.querySelector(`#layerseg [data-layer=${m}]`).click(), mode);
      await page.evaluate(({ lon, lat, z }) => window.__map.jumpTo({ center: [lon, lat], zoom: z }), { ...RING, z });
      await page.waitForFunction(() => window.__map.loaded() && window.__map.areTilesLoaded(), null, { timeout: 30000 }).catch(() => {});
      await sleep(1500);
      const c = await page.evaluate(() => window.__map.queryRenderedFeatures({ layers: ['contour-minor', 'contour-index'] }).length);
      const shot = `ring-${tag}${mode}-z${z}.png`; await page.screenshot({ path: path.join(OUT, shot) });
      results[`ring ${RING.name} ${tag}${mode}@z${z}`] = { contourFeatures: c, failedTiles: failed.length, screenshot: shot };
    };
    for (const z of [15, 18, 20]) await look('terrain', z, '');
    await page.reload();
    await page.waitForFunction(() => window.__map && window.__map.loaded(), null, { timeout: 30000 });
    if (await page.isVisible('#intro-ok')) await page.click('#intro-ok');
    await sleep(1500);
    await look('satellite', 18.5, 'cold-');
    await look('satellite', 20, 'cold-');
  }
  // ---- GPS movement while offline
  const before = await page.textContent('#ro-pos');
  await ctx.setGeolocation({ latitude: EX.lat - 0.004, longitude: EX.lon + 0.006, accuracy: 9 });
  await sleep(2500);
  const after = await page.textContent('#ro-pos');
  const alt = await page.textContent('#ro-map');
  const markerMoved = before !== after;
  await page.click('#btn-centre'); await sleep(1500);
  await page.screenshot({ path: path.join(OUT, 'gps-moved.png') });
  // ---- storage panel offline
  await page.click('#btn-storage');
  await page.click('#st-verify'); await sleep(4000);
  const state = await page.textContent(`.area[data-id="${AREA}"] .state`);
  await page.screenshot({ path: path.join(OUT, 'storage-panel.png') });
  const summary = { area: AREA, results, gps: { before, after, markerMoved, mapElevation: alt }, osmRefresh, osmOffline: osm, storageState: state, consoleErrors: log.slice(0, 20) };
  fs.writeFileSync(path.join(OUT, 'results.json'), JSON.stringify(summary, null, 2));
  console.log(JSON.stringify(summary, null, 2));
  await browser.close();
})().catch(e => { console.error(e); process.exitCode = 1; }).finally(() => { try { server.kill(); } catch (e) {} });
