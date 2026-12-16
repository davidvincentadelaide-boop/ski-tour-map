/* Service worker: app shell precache + offline tile serving from Cache Storage. */
const VERSION = 'shell-20261216231742';
const TILE_CACHE = 'tiles-v1';
const ASSET_V = '20261216231742';  // same value as the ?v= on style.css and app.js in index.html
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

const isTile = (u) => u.hostname === 'cyberjapandata.gsi.go.jp' || u.pathname.includes('/data/contours/') || u.pathname.includes('/data/trailmaps/');

// Weak mountain signal can leave a request hanging for a minute. Give the network a few seconds, then use storage.
const withTimeout = (p, ms) => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), ms))]);

self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);

  if (isTile(url)) {
    e.respondWith((async () => {
      const look = caches.open(TILE_CACHE).then(c => c.match(req.url)).catch(() => undefined);
      // Online, a storage lookup that hangs (a busy or very large store) mustn't leave the map blank: use the network.
      let hit = await (self.navigator.onLine ? Promise.race([look, new Promise(r => setTimeout(() => r('slow'), 2500))]) : look);
      if (hit === 'slow') { try { return await fetch(req); } catch (err) { hit = await look; } }
      if (hit) {
        if (hit.headers.get('x-empty') === '1') return new Response('', { status: 404, headers: { 'x-empty': '1' } });
        return hit;
      }
      try { return await fetch(req); }
      catch (err) { return new Response('', { status: 504, statusText: 'offline, tile not stored' }); }
    })());
    return;
  }

  // OSM lifts, runs and ski-area outlines: saved with each area in the tile store. Network first, so a
  // new build's data replaces the stored copy; offline, serve the stored copy.
  if (url.origin === self.location.origin && url.pathname.includes('/data/osm/')) {
    e.respondWith((async () => {
      const t = await caches.open(TILE_CACHE);
      try {
        const r = await withTimeout(fetch(req, { cache: 'no-cache' }), 4000);
        if (r.ok && await t.match(req.url, { ignoreSearch: true })) await t.put(req.url, r.clone());
        return r;
      } catch (err) { return (await t.match(req.url, { ignoreSearch: true })) || (await caches.match(req, { ignoreSearch: true })) || new Response('', { status: 504 }); }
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
      if (hit === 'slow') { try { const r = await fetch(req); if (r.ok) return r; } catch (err) {} const h2 = await look; if (h2) return h2; }
      else if (hit) return hit;
      try { return await fetch(req); } catch (err) { return (await (await cOpen).match(req, { ignoreSearch: true })) || new Response('', { status: 504 }); }
    })());
  }
});
