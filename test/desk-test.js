// Desk test: the trip's likely failures, simulated in headless Chromium at iPhone 14 size.
//  1. Download one area, then no signal at all (server stopped, browser offline).
//  2. Self-check reads every stored file.
//  3. Fake GPS walk down a real run (OSM geometry) with track recording on.
//  4. Cold start after a simulated week unused: browser closed, reopened offline with the clock 7 days ahead.
//  5. Weak signal: connections accepted but never answered; the app must still open.
//  6. Low storage: the phone refuses to store more during a download; the app must say so.
// Usage: node test/desk-test.js   (writes test/desk-out/ and prints a JSON summary)
const { chromium } = require('playwright');
const { spawn } = require('child_process');
const fs = require('fs'), path = require('path'), net = require('net'), os = require('os');

const AREA = 'hakuba-central', PORT = 8772;
const APP = path.join(__dirname, '..', 'app'), OUT = path.join(__dirname, 'desk-out');
fs.mkdirSync(OUT, { recursive: true });
const sleep = ms => new Promise(r => setTimeout(r, ms));
const serve = () => spawn('python3', ['-m', 'http.server', String(PORT), '--bind', '127.0.0.1'], { cwd: APP, stdio: 'ignore' });
const URL_ = `http://127.0.0.1:${PORT}/`;
const IPHONE = { viewport: { width: 390, height: 844 }, deviceScaleFactor: 1, isMobile: true, hasTouch: true,
  userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1',
  permissions: ['geolocation'] };
const args = process.env.HTTPS_PROXY ? ['--proxy-server=' + process.env.HTTPS_PROXY] : [];

async function open(ctx, errs) {
  const page = ctx.pages()[0] || await ctx.newPage();
  page.on('pageerror', e => errs.push(e.message));
  const t0 = Date.now();
  await page.goto(URL_, { timeout: 60000 }).catch(e => errs.push('goto: ' + e.message.split('\n')[0]));
  const ok = await page.waitForFunction(() => window.__map && window.__map.loaded(), null, { timeout: 60000 }).then(() => true).catch(() => false);
  const secs = (Date.now() - t0) / 1000;
  let fly = null;
  {
    // The safety screen shows once a day; on a later open that day the app launches by itself.
    if (await page.isVisible('#intro-ok').catch(() => false)) await page.click('#intro-ok');
    // Opening fly-in from Japan to the start resort: wait for it to land and note where.
    fly = await page.waitForFunction(() => window.__launch && !window.__flying && (window.__launch !== 'me' || window.__named), null, { timeout: 20000 }).then(() => page.evaluate(() => { const c = __map.getCenter(); return `${window.__launch === 'me' ? 'opened on me (fly-in skipped)' : 'landed'} ${c.lat.toFixed(3)}, ${c.lng.toFixed(3)} z${__map.getZoom().toFixed(1)}, top menu: ${document.getElementById('resort').selectedOptions[0].textContent}`; })).catch(() => 'still flying after 20 s');
  }
  return { page, ok, secs, fly };
}
async function selfCheck(page) {
  await page.click('#btn-storage'); await page.click('#st-selfcheck');
  await page.waitForFunction(() => /Checked/.test(document.getElementById('sc-out').textContent), null, { timeout: 60000 });
  const t = await page.$$eval('#sc-out li', ls => ls.map(l => l.textContent));
  await page.click('[data-close=storage]');
  return t;
}

(async () => {
  const R = {}; const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'desk-'));
  let server = serve(); await sleep(1000);
  let ctx = await chromium.launchPersistentContext(dir, { ...IPHONE, args, geolocation: { latitude: 36.6973, longitude: 137.806, accuracy: 6 } });
  let errs = [];
  let { page } = await open(ctx, errs);
  await page.evaluate(() => navigator.serviceWorker.ready);

  // 1. download one area
  await page.click('#btn-storage'); await page.waitForSelector(`.area[data-id="${AREA}"]`);
  const t0 = Date.now(); await page.click(`.area[data-id="${AREA}"] [data-act=go]`);
  for (;;) {
    await sleep(5000);
    const s = await page.textContent(`.area[data-id="${AREA}"] .state`);
    if (/Fully stored/.test(s)) break;
    if (/MISSING/.test(s) && !(await page.isVisible('#st-stop'))) await page.click(`.area[data-id="${AREA}"] [data-act=go]`);
    if (Date.now() - t0 > 90 * 60e3) throw new Error('download timeout');
  }
  R.download = { minutes: +((Date.now() - t0) / 60e3).toFixed(1) };
  await page.click('[data-close=storage]');

  // no signal at all
  server.kill(); await sleep(500); await ctx.setOffline(true);
  await page.reload(); await page.waitForFunction(() => window.__map && window.__map.loaded(), null, { timeout: 30000 });
  if (await page.isVisible('#intro-ok')) await page.click('#intro-ok');
  R.flyInOffline = await page.waitForFunction(() => window.__launch && !window.__flying && (window.__launch !== 'me' || window.__named), null, { timeout: 20000 }).then(() => page.evaluate(() => { const c = __map.getCenter(); return `${window.__launch === 'me' ? 'opened on me (fly-in skipped)' : 'landed'} ${c.lat.toFixed(3)}, ${c.lng.toFixed(3)} z${__map.getZoom().toFixed(1)}, top menu: ${document.getElementById('resort').selectedOptions[0].textContent}`; })).catch(() => 'still flying after 20 s');
  R.overviewStored = await page.evaluate(async () => { const m = await missingOf(overviewUrls(), null, true); return (overviewUrls().length - m.length) + ' of ' + overviewUrls().length; });

  // 2. self-check offline
  R.selfCheckOffline = await selfCheck(page);

  // 3. GPS walk down the longest named run in the area, track on
  const run = await page.evaluate(async () => {
    const fc = await (await fetch('data/osm/hakuba-central.geojson')).json();
    const len = c => c.reduce((s, p, i) => i ? s + Math.hypot(p[0] - c[i - 1][0], p[1] - c[i - 1][1]) : 0, 0);
    const r = fc.features.filter(f => f.properties.kind === 'run' && f.geometry.type === 'LineString' && f.properties.name).sort((a, b) => len(b.geometry.coordinates) - len(a.geometry.coordinates))[0];
    return { name: r.properties.name, coords: r.geometry.coordinates };
  });
  // Start recording with the quick switch (REC spot on the readout line), as on the hill.
  if (!(await page.evaluate(() => tracking))) await page.click('#btn-rec');
  const quick = await page.evaluate(() => ({ tracking, awake, rec: document.getElementById('btn-rec').classList.contains('on') ? 'REC on' : 'REC off', detailOpen: !document.getElementById('ro-more').hidden }));
  await page.click('#btn-centre');
  const step = Math.max(1, Math.floor(run.coords.length / 40)); const eles = new Set(); let moved = 0, prev = null;
  for (let i = 0; i < run.coords.length; i += step) {
    const [lon, lat] = run.coords[i];
    await ctx.setGeolocation({ latitude: lat, longitude: lon, accuracy: 7 }); await sleep(450);
    const pos = await page.evaluate(() => me && [me.lon, me.lat]); if (prev && pos && (pos[0] !== prev[0] || pos[1] !== prev[1])) moved++; prev = pos;
    eles.add(await page.evaluate(() => mapEle != null ? Math.round(mapEle) : null));
  }
  await sleep(1500);
  R.walk = { run: run.name, fixes: Math.ceil(run.coords.length / step), markerMoves: moved, distinctElevations: eles.size,
    trackPoints: await page.evaluate(() => trackPts.length), quickSwitch: quick, coverage: await page.textContent('#ro-line') };
  await page.screenshot({ path: path.join(OUT, 'walk.png') });

  // 4. cold start after a week: close everything, reopen offline with the clock 7 days ahead
  await ctx.close();
  ctx = await chromium.launchPersistentContext(dir, { ...IPHONE, args, offline: true, geolocation: { latitude: 36.6973, longitude: 137.806, accuracy: 6 } });
  await ctx.addInitScript(() => { const off = 7 * 864e5, D = Date; class FD extends D { constructor(...a) { super(...(a.length ? a : [D.now() + off])); } static now() { return D.now() + off; } } window.Date = FD; });
  errs = [];
  const cold = await open(ctx, errs); page = cold.page;
  R.coldStartAfterWeek = { opened: cold.ok, seconds: cold.secs, flyIn: cold.fly, dateInPage: await page.evaluate(() => new Date().toDateString()),
    trackKept: await page.evaluate(() => trackPts.length), selfCheck: await selfCheck(page),
    liftsOnScreen: await page.evaluate(() => window.__map.queryRenderedFeatures({ layers: ['osm-lift'] }).length) };
  await page.screenshot({ path: path.join(OUT, 'cold-start.png') });
  await ctx.close();

  // 5. weak signal: a server that accepts connections and never answers
  const hang = net.createServer(s => s.on('error', () => {})).listen(PORT, '127.0.0.1');
  ctx = await chromium.launchPersistentContext(dir, { ...IPHONE, args, geolocation: { latitude: 36.6973, longitude: 137.806, accuracy: 6 } });
  errs = [];
  const weak = await open(ctx, errs); page = weak.page;
  R.weakSignal = { opened: weak.ok, seconds: weak.secs, flyIn: weak.fly };
  await ctx.close(); hang.close(); await sleep(300);

  // 6. low storage: online again, but the phone refuses to store more after a few bundles
  server = serve(); await sleep(1000);
  ctx = await chromium.launchPersistentContext(dir, { ...IPHONE, args, geolocation: { latitude: 36.6973, longitude: 137.806, accuracy: 6 } });
  // Small files go to Cache Storage, map tiles to IndexedDB bundles: refuse both once a few are stored.
  await ctx.addInitScript(() => { const put = Cache.prototype.put; let n = 0; Cache.prototype.put = function (...a) { if (++n > 400 && !String(a[0].url || a[0]).includes('/shell-')) return Promise.reject(new DOMException('Quota exceeded', 'QuotaExceededError')); return put.apply(this, a); };
    const iput = IDBObjectStore.prototype.put; let m = 0; IDBObjectStore.prototype.put = function (...a) { if (this.name === 'bundles' && ++m > 5) throw new DOMException('Quota exceeded', 'QuotaExceededError'); return iput.apply(this, a); }; });
  errs = [];
  ({ page } = await open(ctx, errs));
  await page.click('#btn-storage'); await page.waitForSelector('.area[data-id="madarao-tangram"]');
  await page.click('.area[data-id="madarao-tangram"] [data-act=go]');
  await page.waitForFunction(() => !document.getElementById('st-download').disabled && /full|failed/i.test(document.getElementById('st-status').textContent), null, { timeout: 180000 }).catch(() => {});
  await page.click('[data-close=storage]'); await sleep(2000);   // the app re-checks storage after a download ends
  R.lowStorage = { status: await page.textContent('#st-status'), state: await page.textContent('.area[data-id="madarao-tangram"] .state'),
    warnBar: await page.evaluate(() => { const w = document.getElementById('warnbar'); return w.hidden ? '(hidden)' : w.textContent; }), pageErrors: errs };
  await page.screenshot({ path: path.join(OUT, 'low-storage.png') });
  await ctx.close(); server.kill();
  fs.rmSync(dir, { recursive: true, force: true });
  console.log(JSON.stringify(R, null, 1));
})().catch(e => { console.error(e); process.exit(1); });
