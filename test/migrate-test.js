// Migration test: download an area with an OLD build, switch the server to the NEW build, check the old maps still
// work offline, run Self-check, repack with Download / resume counting network tile requests, then check offline
// again and run Self-check.
// Old builds: eb1c930 (one Cache Storage entry per tile, tiles-v1) and 0ee959f (build 20261217022529: tiles in Blobs,
// IndexedDB store 'bundles'). With CORRUPT=n the first n old-format bundles are cut short after the switch, as if the
// phone couldn't read them back: the map must fall back, Self-check must say so, and the repack must download them.
// Usage: git worktree add /tmp/old eb1c930
//        node test/migrate-test.js /tmp/old/app app madarao-tangram 8786
const { chromium } = require('playwright');
const { spawn } = require('child_process');
const [OLD, NEW, AREA, PORT] = process.argv.slice(2);
let server; const sleep = ms => new Promise(r => setTimeout(r, ms));
const serve = dir => spawn('python3', ['-m', 'http.server', PORT, '--bind', '127.0.0.1'], { cwd: dir, stdio: 'ignore' });
const PT = { lat: 36.8670, lon: 138.2830 };   // Madarao, inside the area
async function waitState(page, re, label) {
  let last = '', t0 = Date.now();
  for (;;) { await sleep(3000); const s = await page.textContent(`.area[data-id="${AREA}"] .state`);
    if (s !== last) { console.log(label, s); last = s; } if (re.test(s)) return s;
    if (/MISSING/.test(s) && !(await page.isVisible('#st-stop'))) await page.click(`.area[data-id="${AREA}"] [data-act=go]`);
    if (Date.now() - t0 > 40 * 60e3) throw new Error('timeout'); }
}
async function renderCheck(page) {
  return page.evaluate(async (p) => {
    document.querySelector('#layerseg [data-layer=terrain]').click();
    __map.jumpTo({ center: [p.lon, p.lat], zoom: 15 });
    await new Promise(r => { const f = () => __map.areTilesLoaded() ? r() : setTimeout(f, 300); setTimeout(f, 800); });
    await new Promise(r => setTimeout(r, 800));
    const c = __map.queryRenderedFeatures({ layers: ['contour-minor', 'contour-index'] }).length;
    const ph = await fetch(`https://cyberjapandata.gsi.go.jp/xyz/seamlessphoto/16/${Math.floor((p.lon + 180) / 360 * 65536)}/${Math.floor((1 - Math.log(Math.tan(p.lat * Math.PI / 180) + 1 / Math.cos(p.lat * Math.PI / 180)) / Math.PI) / 2 * 65536)}.jpg`).then(r => r.status + ' ' + r.headers.get('content-type')).catch(e => 'ERR');
    return { contours: c, photoZ16: ph };
  }, PT);
}
(async () => {
  server = serve(OLD); await sleep(1000);
  const args = process.env.HTTPS_PROXY ? ['--proxy-server=' + process.env.HTTPS_PROXY] : [];
  const browser = await chromium.launch({ args });
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, geolocation: { latitude: PT.lat, longitude: PT.lon }, permissions: ['geolocation'] });
  const page = await ctx.newPage(); const errs = []; page.on('pageerror', e => errs.push(e.message));
  let gsiReq = 0; page.on('request', r => { if (r.url().includes('cyberjapandata')) gsiReq++; });
  await page.goto(`http://127.0.0.1:${PORT}/`); await page.waitForFunction(() => window.__map && window.__map.loaded());
  if (await page.isVisible('#intro-ok')) await page.click('#intro-ok');
  await page.evaluate(() => navigator.serviceWorker.ready);
  await page.click('#btn-storage'); await page.waitForSelector(`.area[data-id="${AREA}"]`);
  await page.click(`.area[data-id="${AREA}"] [data-act=go]`);
  await waitState(page, /Fully stored/, 'OLD');
  console.log('old store usage MB', ((await page.evaluate(async () => (await navigator.storage.estimate()).usage)) / 1e6).toFixed(0));
  // ---- switch to the new build (reload until the page runs it)
  const oldBuild = await page.evaluate(() => window.APP_BUILD);
  server.kill(); await sleep(500); server = serve(NEW); await sleep(1000);
  for (let i = 0; i < 6; i++) {
    await page.reload(); await page.waitForFunction(() => window.__map && window.__map.loaded(), null, { timeout: 30000 });
    if (await page.evaluate((b) => window.APP_BUILD !== b, oldBuild)) break; await sleep(3000);
  }
  if (await page.isVisible('#intro-ok')) await page.click('#intro-ok');
  await sleep(4000);
  const before = await page.evaluate(async () => ({ build: APP_BUILD, oldStore: await caches.has('tiles-v1'), oldBundles: (await tdb.v1Keys()).length, blocks: (await tdb.doneKeys()).length, warn: document.getElementById('warnbar').hidden ? '(hidden)' : document.getElementById('warnbar').textContent }));
  console.log('after update', JSON.stringify(before));
  if (+process.env.CORRUPT) console.log('cut short', await page.evaluate(async (n) => {
    const db = await new Promise(r => { const q = indexedDB.open('skimap-tiles'); q.onsuccess = () => r(q.result); });
    const ids = await new Promise(r => { const q = db.transaction('bundles').objectStore('bundles').getAllKeys(); q.onsuccess = () => r(q.result.filter(k => /seamlessphoto\|1[56]\|/.test(k)).slice(0, n)); });
    for (const id of ids) await new Promise(r => { const t = db.transaction('bundles', 'readwrite'); const s = t.objectStore('bundles'); s.get(id).onsuccess = (e) => { const v = e.target.result; v.blob = v.blob.slice(0, 10); s.put(v); }; t.oncomplete = r; });
    db.close(); navigator.serviceWorker.controller.postMessage('bundles'); return ids; }, +process.env.CORRUPT));
  // old maps still usable offline before repack. On the phone the update lands on wifi: wait for the new worker to take over.
  const t9 = Date.now();
  await page.waitForFunction(async () => { const r = await navigator.serviceWorker.getRegistration(); return r && !r.waiting && !r.installing; }, null, { timeout: 120000, polling: 1000 });
  console.log('new worker active after', Date.now() - t9, 'ms');
  server.kill(); await ctx.setOffline(true); await page.reload({ waitUntil: 'commit' }).catch(e => console.log('reload', e.message.slice(0, 80)));
  await page.waitForFunction(() => window.__map && window.__map.loaded(), null, { timeout: 30000 }).catch(async e => { console.log('NOT LOADED', await page.evaluate(() => document.readyState + ' ' + document.title + ' ' + (document.getElementById('boot') ? 'boot up' : 'no boot')).catch(x => x.message)); throw e; });
  if (await page.isVisible('#intro-ok')) await page.click('#intro-ok');
  console.log('offline before repack', JSON.stringify(await renderCheck(page)));
  await page.click('#btn-storage'); await sleep(2500);
  console.log('panel state', await page.textContent(`.area[data-id="${AREA}"] .state`));
  await page.click('#st-selfcheck'); await page.waitForFunction(() => /Checked/.test(document.getElementById('sc-out').textContent), null, { timeout: 120000 });
  console.log('selfcheck before repack', (await page.textContent('#sc-out')).replace(/\s+/g, ' ').slice(0, 500));
  // repack on "wifi"
  await ctx.setOffline(false); server = serve(NEW); await sleep(1000);
  await page.reload(); await page.waitForFunction(() => window.__map && window.__map.loaded());
  if (await page.isVisible('#intro-ok')) await page.click('#intro-ok');
  await page.click('#btn-storage'); await page.waitForSelector(`.area[data-id="${AREA}"]`);
  gsiReq = 0; const t0 = Date.now();
  await page.click(`.area[data-id="${AREA}"] [data-act=go]`);
  await waitState(page, /Fully stored/, 'NEW');
  await sleep(3000);
  const after = await page.evaluate(async () => ({ oldStore: await caches.has('tiles-v1'), oldBundles: (await tdb.v1Keys()).length, blocks: (await tdb.doneKeys()).length, usageMB: Math.round((await navigator.storage.estimate()).usage / 1e6), status: document.getElementById('st-status').textContent, warn: document.getElementById('warnbar').hidden ? '(hidden)' : document.getElementById('warnbar').textContent }));
  console.log('repack', ((Date.now() - t0) / 1000).toFixed(0), 's, GSI requests during repack', gsiReq, JSON.stringify(after));
  await page.click('[data-close=storage]');
  server.kill(); await ctx.setOffline(true); await page.reload({ waitUntil: 'commit' }).catch(e => console.log('reload', e.message.slice(0, 80)));
  const t1 = Date.now();
  await page.waitForFunction(() => window.__map && window.__map.loaded(), null, { timeout: 30000 }).catch(async e => { console.log('NOT LOADED', await page.evaluate(() => document.readyState + ' ' + document.title + ' ' + (document.getElementById('boot') ? 'boot up' : 'no boot')).catch(x => x.message)); throw e; });
  console.log('offline reload to map loaded ms', Date.now() - t1);
  if (await page.isVisible('#intro-ok')) await page.click('#intro-ok');
  console.log('offline after repack', JSON.stringify(await renderCheck(page)));
  await page.click('#btn-storage'); await sleep(2000);
  await page.click('#st-selfcheck'); await page.waitForFunction(() => /Checked/.test(document.getElementById('sc-out').textContent), null, { timeout: 120000 });
  console.log('selfcheck', (await page.textContent('#sc-out')).replace(/\s+/g, ' ').slice(0, 600));
  console.log('page errors', JSON.stringify(errs));
  await browser.close();
})().catch(e => { console.error('FAIL', e); try { server.kill(); } catch (x) {} process.exit(1); });
