/* Service worker: app shell precache + offline tile serving from the bundled tile store. */
const VERSION = 'shell-20261217022529';
const TILE_CACHE = 'tiles-v1';
const ASSET_V = '20261217022529';  // same value as the ?v= on style.css and app.js in index.html
const SHELL = [
  './', 'index.html', `app.js?v=${ASSET_V}`, `style.css?v=${ASSET_V}`, 'manifest.webmanifest',
  'vendor/maplibre-gl.js', 'vendor/maplibre-gl.css',
  'fonts/Noto Sans Regular/0-255.pbf',
  'data/areas.json', 'data/trailmaps.json', 'data/resorts.geojson', 'data/guide.json', 'data/declination.json', 'guide.html',
  'icons/icon-192.png', 'icons/icon-512.png', 'icons/apple-touch-icon.png', 'icons/maskable-192.png', 'icons/maskable-512.png',
];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(VERSION).then(c => c.addAll(SHELL.map(u => new Request(u, { cache: 'reload' })))).then(() => self.skipWaiting()));
});
self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k.startsWith('shell-') && k !== VERSION).map(k => caches.delete(k))))
    .then(() => self.clients.claim()));
});

const FILE_CACHE = 'files-v2';
const isTile = (u) => u.hostname === 'cyberjapandata.gsi.go.jp' || u.pathname.includes('/data/contours/') || u.pathname.includes('/data/trailmaps/');

// Weak mountain signal can leave a request hanging for a minute. Give the network a few seconds, then use storage.
const withTimeout = (p, ms) => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), ms))]);

/* Map tiles are stored in bundles (IndexedDB 'skimap-tiles', see app.js): one record per area, layer, zoom and block of
   16 x 16 tiles (8 x 8 from z17), with an index of where each tile sits in the record's Blob. */
function tileOf(u) {
  let m = u.hostname === 'cyberjapandata.gsi.go.jp' && /^\/xyz\/([^/]+)\/(\d+)\/(\d+)\/(\d+)\.\w+$/.exec(u.pathname);
  if (m) return { layer: m[1], z: +m[2], x: +m[3], y: +m[4] };
  m = /\/data\/contours\/(\d+)\/(\d+)\/(\d+)\.pbf$/.exec(u.pathname);
  return m ? { layer: 'contours', z: +m[1], x: +m[2], y: +m[3] } : null;
}
function blockOf(t) { const s = t.z >= 17 ? 3 : 4, w = 1 << s; return { key: `${t.layer}|${t.z}|${t.x >> s}|${t.y >> s}`, slot: (t.x & (w - 1)) + (t.y & (w - 1)) * w }; }
let dbp = null;
const openDb = () => dbp || (dbp = new Promise((res, rej) => { const r = indexedDB.open('skimap-tiles', 1);
  r.onupgradeneeded = () => r.result.createObjectStore('bundles', { keyPath: 'id' }); r.onsuccess = () => res(r.result); r.onerror = () => { dbp = null; rej(r.error); }; }));
const dbReq = async (fn) => { const db = await openDb(); return new Promise((res, rej) => { const q = fn(db.transaction('bundles').objectStore('bundles')); q.onsuccess = () => res(q.result); q.onerror = () => rej(q.error); }); };
let index = null, indexAt = 0, indexP = null;   // block key -> ids of the bundles that cover it (one per area)
function loadIndex() {
  return indexP || (indexP = dbReq(s => s.getAllKeys()).then(keys => {
    const m = new Map(); for (const k of keys) { const bk = k.slice(k.indexOf('|') + 1); if (!m.has(bk)) m.set(bk, []); m.get(bk).push(k); }
    index = m; indexAt = Date.now();
  }).finally(() => { indexP = null; }));
}
const recs = new Map();   // the last few bundles read (their Blobs aren't read, only sliced)
async function getRec(id) {
  if (recs.has(id)) { const r = recs.get(id); recs.delete(id); recs.set(id, r); return r; }
  const r = await dbReq(s => s.get(id)); recs.set(id, r); if (recs.size > 12) recs.delete(recs.keys().next().value); return r;
}
self.addEventListener('message', (e) => { if (e.data === 'bundles') { index = null; recs.clear(); } });
async function fromBundles(url) {
  const t = tileOf(url); if (!t) return null;
  const b = blockOf(t);
  if (!index) await loadIndex();
  let ids = index.get(b.key);
  if (!ids && Date.now() - indexAt > 10000) { await loadIndex(); ids = index.get(b.key); }   // stored since the list was read
  for (const id of ids || []) {
    const r = await getRec(id); if (!r) continue;
    const off = r.idx[b.slot * 2], len = r.idx[b.slot * 2 + 1];
    if (len < 0) continue;   // not part of that area
    if (len === 0) return new Response('', { status: 404, headers: { 'x-empty': '1' } });
    return new Response(r.blob.slice(off, off + len, r.type), { headers: { 'Content-Type': r.type || 'application/octet-stream' } });
  }
  return null;
}
// Builds before 17 Dec 2026 stored one Cache Storage entry per tile ('tiles-v1'). Still read until the app deletes it.
let oldGone = false;
async function fromOld(req) {
  if (oldGone) return undefined;
  if (!(await caches.has(TILE_CACHE))) { oldGone = true; return undefined; }
  return (await caches.open(TILE_CACHE)).match(req.url);
}
async function stored(req, url) {
  try { const r = await fromBundles(url); if (r) return r; } catch (e) {}
  try { const r = await (await caches.open(FILE_CACHE)).match(req.url); if (r) return r; } catch (e) {}
  try { return await fromOld(req); } catch (e) { return undefined; }
}

self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);

  if (isTile(url)) {
    e.respondWith((async () => {
      const look = stored(req, url);
      // Online, a storage lookup that hangs (a busy store) mustn't leave the map blank: use the network.
      let hit = await (self.navigator.onLine ? Promise.race([look, new Promise(r => setTimeout(() => r('slow'), 2500))]) : look);
      // Network fetches get a time limit: a request left hanging (signal lost mid-load) would also hold up the next app update.
      if (hit === 'slow') { try { return await withTimeout(fetch(req), 20000); } catch (err) { hit = await look; } }
      if (hit) {
        if (hit.headers.get('x-empty') === '1') return new Response('', { status: 404, headers: { 'x-empty': '1' } });
        return hit;
      }
      try { return await withTimeout(fetch(req), 20000); }
      catch (err) { return new Response('', { status: 504, statusText: 'offline, tile not stored' }); }
    })());
    return;
  }

  // OSM lifts, runs and ski-area outlines: saved with each area in the tile store. Network first, so a
  // new build's data replaces the stored copy; offline, serve the stored copy.
  if (url.origin === self.location.origin && url.pathname.includes('/data/osm/')) {
    e.respondWith((async () => {
      const f = await caches.open(FILE_CACHE);
      const have = async () => (await f.match(req.url, { ignoreSearch: true })) || (await fromOld(req).catch(() => undefined));
      try {
        const r = await withTimeout(fetch(req, { cache: 'no-cache' }), 4000);
        if (r.ok && await have()) await f.put(req.url, r.clone());
        return r;
      } catch (err) { return (await have()) || (await caches.match(req, { ignoreSearch: true })) || new Response('', { status: 504 }); }
    })());
    return;
  }

  if (url.origin === self.location.origin) {
    e.respondWith((async () => {
      if (req.mode === 'navigate') {
        // Network first for the page so updates arrive; fall back to the cached shell offline. Storage isn't touched
        // before the network answers, so the page can't wait on it when there's signal.
        try { const r = await withTimeout(fetch(req), 3000); return r; } catch (err) { const c = await caches.open(VERSION); return (await c.match(req, { ignoreSearch: true })) || (await c.match('index.html')) || (await c.match('./')); }
      }
      const cOpen = caches.open(VERSION);
      // Exact match only, so a new page never gets an old style.css or app.js; offline, fall back to any cached copy.
      // Online, don't let a slow storage read (the first one after launch, on a phone holding every area) hold up the app's
      // own files: after 1.5 s use the network copy, which is the same versioned file.
      const look = cOpen.then(c => c.match(req)).catch(() => undefined);
      const hit = await (self.navigator.onLine ? Promise.race([look, new Promise(r => setTimeout(() => r('slow'), 1500))]) : look);
      if (hit === 'slow') { try { const r = await withTimeout(fetch(req), 20000); if (r.ok) return r; } catch (err) {} const h2 = await look; if (h2) return h2; }
      else if (hit) return hit;
      try { return await withTimeout(fetch(req), 20000); } catch (err) { return (await (await cOpen).match(req, { ignoreSearch: true })) || new Response('', { status: 504 }); }
    })());
  }
});
