/* Service worker: app shell precache + offline tile serving from the bundled tile store. */
const VERSION = 'shell-20261217115441';
const TILE_CACHE = 'tiles-v1';
const ASSET_V = '20261217115441';  // same value as the ?v= on style.css and app.js in index.html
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

/* Map tiles are stored one record per tile, bytes as an ArrayBuffer (IndexedDB store 'tiles', key
   'layer/z/x/y', database 'skimap-tiles2'; see app.js). Build 20261217022529 stored blocks of tiles in Blobs (database
   'skimap-tiles', store 'bundles'); those are still
   read until an area is repacked, but each tile is read in full before it is served, and one that won't read back
   (seen on iPhone [?]) falls through to the other stores and the network instead of reaching the map broken. */
function tileOf(u) {
  let m = u.hostname === 'cyberjapandata.gsi.go.jp' && /^\/xyz\/([^/]+)\/(\d+)\/(\d+)\/(\d+)\.\w+$/.exec(u.pathname);
  if (m) return { layer: m[1], z: +m[2], x: +m[3], y: +m[4] };
  m = /\/data\/contours\/(\d+)\/(\d+)\/(\d+)\.pbf$/.exec(u.pathname);
  return m ? { layer: 'contours', z: +m[1], x: +m[2], y: +m[3] } : null;
}
function blockOf(t) { const s = t.z >= 17 ? 3 : 4, w = 1 << s; return { key: `${t.layer}|${t.z}|${t.x >> s}|${t.y >> s}`, slot: (t.x & (w - 1)) + (t.y & (w - 1)) * w }; }
const TYPES = { jpg: 'image/jpeg', png: 'image/png', pbf: 'application/x-protobuf' };
let dbp = null, v1p = null, v1gone = false;
const openDb = () => dbp || (dbp = new Promise((res, rej) => {
  const r = indexedDB.open('skimap-tiles2', 1);
  r.onupgradeneeded = () => { const db = r.result; db.createObjectStore('tiles'); db.createObjectStore('done', { keyPath: 'id' }); };   // same in app.js
  r.onsuccess = () => { const db = r.result; db.onversionchange = () => { db.close(); dbp = null; }; res(db); };
  r.onerror = () => { dbp = null; rej(r.error); };
}));
// The old-format database, at whatever version it has; never created or upgraded here. Null once it's gone.
const openV1 = () => v1gone ? Promise.resolve(null) : v1p || (v1p = new Promise((res) => {
  let r; try { r = indexedDB.open('skimap-tiles'); } catch (e) { return res(null); }
  r.onupgradeneeded = () => { try { r.transaction.abort(); } catch (e) {} };
  r.onsuccess = () => { const db = r.result; db.onversionchange = () => { db.close(); v1p = null; v1gone = true; index = null; };   // being deleted: done with it
    if (!db.objectStoreNames.contains('bundles')) { db.close(); return res(null); } res(db); };
  r.onerror = () => res(null);
}));
const dbReq = async (store, fn) => { const db = await (store === 'bundles' ? openV1() : openDb()); if (!db) return undefined;
  return new Promise((res, rej) => { const q = fn(db.transaction(store).objectStore(store)); q.onsuccess = () => res(q.result); q.onerror = () => rej(q.error); }); };
const empty404 = () => new Response('', { status: 404, headers: { 'x-empty': '1' } });
async function fromTiles(t, url) {
  const v = await dbReq('tiles', s => s.get(`${t.layer}/${t.z}/${t.x}/${t.y}`));
  if (!(v instanceof ArrayBuffer)) return null;
  if (!v.byteLength) return empty404();
  return new Response(v, { headers: { 'Content-Type': TYPES[url.pathname.split('.').pop()] || 'application/octet-stream' } });
}
// Old-format bundles: block key -> ids (one per area). Empty once every area is repacked.
let index = null, indexAt = 0, indexP = null;
function loadIndex() {
  return indexP || (indexP = dbReq('bundles', s => s.getAllKeys()).then((keys = []) => {
    const m = new Map(); for (const k of keys) { const bk = k.slice(k.indexOf('|') + 1); if (!m.has(bk)) m.set(bk, []); m.get(bk).push(k); }
    index = m; indexAt = Date.now();
  }).finally(() => { indexP = null; }));
}
const recs = new Map();
self.addEventListener('message', (e) => { if (e.data === 'bundles') { index = null; recs.clear(); } });
async function fromBundles(t, url) {
  const b = blockOf(t);
  if (!index) await loadIndex();
  if (!index.size) return null;
  for (const id of index.get(b.key) || []) {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        let r = attempt ? null : recs.get(id);
        if (!r) { r = await dbReq('bundles', s => s.get(id)); if (!r) break; recs.set(id, r); if (recs.size > 6) recs.delete(recs.keys().next().value); }
        const off = r.idx[b.slot * 2], len = r.idx[b.slot * 2 + 1];
        if (len < 0) break;   // not part of that area
        if (len === 0) return empty404();
        const buf = await r.blob.slice(off, off + len).arrayBuffer();   // read it all now: a failed read is caught here
        if (buf.byteLength !== len) throw new Error('short read');
        return new Response(buf, { headers: { 'Content-Type': r.type || TYPES[url.pathname.split('.').pop()] || 'application/octet-stream' } });
      } catch (e) { recs.delete(id); }
    }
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
  const t = tileOf(url);
  if (t) {
    try { const r = await fromTiles(t, url); if (r) return r; } catch (e) {}
    try { const r = await fromBundles(t, url); if (r) return r; } catch (e) {}
  }
  try { const r = await (await caches.open(FILE_CACHE)).match(req.url); if (r) return r; } catch (e) {}
  try { return await fromOld(req); } catch (e) { return undefined; }
}

self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);

  if (isTile(url)) {
    // The app's own downloads (cache 'no-store') go to the network: a damaged stored copy must not be stored again.
    if (req.cache === 'no-store') return;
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
