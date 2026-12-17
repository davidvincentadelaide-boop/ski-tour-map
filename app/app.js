window.APP_BUILD = '20261217115441';  // must match index.html and style.css (build/bump-version.sh)
/* Ski Tour Map: offline GSI map with vector contours, GPS, downloads and lines. */
'use strict';

const BASE = location.href.replace(/[#?].*$/, '').replace(/[^/]*$/, '');
const GSI = 'https://cyberjapandata.gsi.go.jp/xyz';
const TILE_CACHE = 'tiles-v1';
const DL_CONCURRENCY = 4;            // polite to GSI: few parallel requests
const LS = window.localStorage;
// The safety screen shows once per calendar day (phone's local time); later opens that day go straight to the map.
const todayKey = () => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
const introSeenToday = LS.getItem('introDay') === todayKey();
if (introSeenToday) document.getElementById('intro').hidden = true;   // no flash of the screen before the map loads

let MANIFEST = null;
let map;
// Terrain is the default base map. A choice the user made keeps: anything they tapped (marked 'modeUser'), and any
// saved Satellite or Terrain (only a tap could set those). A saved 'blend' with no mark is just the old default.
LS.removeItem('view');   // the last map view is no longer restored at launch (the app opens over Japan)
let mode = (() => { const m = LS.getItem('mode'); return m && (LS.getItem('modeUser') || m !== 'blend') ? m : 'terrain'; })();
if (!LS.getItem('contourStyle2')) { LS.removeItem('opacity'); LS.setItem('contourStyle2', '1'); } // new contour style: reset old 50% default
let contourOpacity = +(LS.getItem('opacity') ?? 85);

/* ------------------------------------------------------------ IndexedDB (lines + area records) */
const idb = (() => {
  let dbp;
  function open() {
    if (!dbp) dbp = new Promise((res, rej) => {
      const r = indexedDB.open('skimap', 3);
      r.onupgradeneeded = (e) => {
        const db = r.result;
        if (e.oldVersion < 1) { db.createObjectStore('lines', { keyPath: 'id' }); db.createObjectStore('areas', { keyPath: 'id' }); }
        if (e.oldVersion < 2) db.createObjectStore('trackpts', { autoIncrement: true });   // recorded track, one point per record
        if (e.oldVersion < 3) db.createObjectStore('trailmaps', { keyPath: 'id' });         // official trail maps the user added, one per resort
      };
      r.onsuccess = () => res(r.result);
      r.onerror = () => rej(r.error);
    });
    return dbp;
  }
  async function tx(store, fn, rw = 'readonly') {
    const db = await open();
    return new Promise((res, rej) => {
      const t = db.transaction(store, rw); const s = t.objectStore(store);
      const out = fn(s); t.oncomplete = () => res(out instanceof IDBRequest ? out.result : out); t.onerror = () => rej(t.error);
    });
  }
  return {
    all: (store) => tx(store, s => s.getAll()),
    get: (store, id) => tx(store, s => s.get(id)),
    put: (store, v) => tx(store, s => s.put(v), 'readwrite'),
    del: (store, id) => tx(store, s => s.delete(id), 'readwrite'),
    add: (store, v) => tx(store, s => s.add(v), 'readwrite'),
    clear: (store) => tx(store, s => s.clear(), 'readwrite'),
  };
})();

/* ------------------------------------------------------------ map style */
const RUN_COLOR = ['match', ['get', 'difficulty'], 'easy', '#1e9e3a', 'intermediate', '#d32f2f', 'advanced', '#000000', '#777777'];
const OSM_LAYERS = ['osm-run-area', 'osm-run-casing', 'osm-run', 'osm-run-unknown', 'osm-road-casing', 'osm-road', 'osm-lift-casing', 'osm-lift', 'osm-lift-end', 'osm-run-label', 'osm-lift-label'];
let showOsm = LS.getItem('osm') !== '0';
let showGuide = LS.getItem('guide') === '1';
// On by default, for existing installs too, unless the user has switched it off themselves ('skiareaUser').
let showSkiArea = LS.getItem('skiareaUser') ? LS.getItem('skiarea') === '1' : true;
const GUIDE_LAYERS = ['guide-zone-fill', 'guide-zone-line', 'guide-zone-dash', 'guide-zone-label', 'guide-pt', 'guide-label', 'guide-gate'];
const SKIAREA_LAYERS = ['skiarea-casing', 'skiarea-line'];
const ROAD_NAME = /林道|迂回路|ロード|\b[Rr]oad\b|\b[Tt]raverse\b|\b[Cc]onnection\b/;
const LIFT_COLOR = '#ffd60a';
const GUIDE_COLOR = ['match', ['get', 'kind'], 'gate', '#b35c00', 'nogo', '#444444', 'info', '#6a3d9a', 'beginner', '#3d6f8f', '#2f6ea5'];
const GUIDE_TAG = { zone: 'Zone', gate: 'Gate', nogo: 'No-go', info: 'Info', beginner: 'Beginner area' };
// Contours: on the photo (Blend) a near-white line with a thin dark casing reads over dark forest,
// bright clearings and autumn foliage alike; on Terrain, classic topo brown.
let showSlope = LS.getItem('slope') === '1';
// Slope bands (degrees). Steepness only: not avalanche risk, and gentler slopes are not 'safe'.
const SLOPE_BANDS = [[45, [155, 47, 174, 175]], [40, [226, 30, 40, 160]], [35, [255, 140, 0, 150]], [30, [255, 214, 0, 140]]];
let darkMap = LS.getItem('dark') === '1', batterySaver = LS.getItem('saver') === '1';
const lightTopo = () => mode === 'terrain' && !darkMap;   // dark map draws Terrain dark, with light contours
function contourColor() { return lightTopo() ? '#9a5a22' : '#fffdf5'; }
function indexColor() { return lightTopo() ? '#5c2e08' : '#fffdf5'; }
function casingColor() { return lightTopo() ? '#ffffff' : '#1a1206'; }
function buildStyle() {
  return {
    version: 8,
    glyphs: BASE + 'fonts/{fontstack}/{range}.pbf',
    sources: {
      photo: { type: 'raster', tiles: ['gsiphoto://{z}/{x}/{y}'], tileSize: 256, minzoom: 2, maxzoom: 18 },
      hillshade: { type: 'raster', tiles: [GSI + '/hillshademap/{z}/{x}/{y}.png'], tileSize: 256, minzoom: 2, maxzoom: 16 },
      relief: { type: 'raster', tiles: [GSI + '/relief/{z}/{x}/{y}.png'], tileSize: 256, minzoom: 5, maxzoom: 15 },
      slope: { type: 'raster', tiles: ['slope://{z}/{x}/{y}'], tileSize: 256, minzoom: 13, maxzoom: 15 },
      contours: { type: 'vector', tiles: [BASE + 'data/contours/{z}/{x}/{y}.pbf'], minzoom: 12, maxzoom: 15 },
      areas: { type: 'geojson', data: BASE + 'data/resorts.geojson' },
      osm: { type: 'geojson', data: { type: 'FeatureCollection', features: [] } },
      guide: { type: 'geojson', data: { type: 'FeatureCollection', features: [] } },
      lines: { type: 'geojson', data: { type: 'FeatureCollection', features: [] } },
      track: { type: 'geojson', data: { type: 'FeatureCollection', features: [] } },
      draft: { type: 'geojson', data: { type: 'FeatureCollection', features: [] } },
      acc: { type: 'geojson', data: { type: 'FeatureCollection', features: [] } },
    },
    layers: [
      { id: 'bg', type: 'background', paint: { 'background-color': '#f3f1ea' } },
      { id: 'photo', type: 'raster', source: 'photo', paint: { 'raster-fade-duration': 0 } },
      { id: 'hillshade', type: 'raster', source: 'hillshade', paint: { 'raster-fade-duration': 0, 'raster-saturation': -1, 'raster-brightness-min': 0.5, 'raster-contrast': -0.1, 'raster-opacity': 0.7 } },
      { id: 'relief', type: 'raster', source: 'relief', paint: { 'raster-opacity': 0.45, 'raster-fade-duration': 0 } },
      { id: 'area-outline', type: 'line', source: 'areas', paint: { 'line-color': '#00e5ff', 'line-width': 1.5, 'line-dasharray': [3, 3], 'line-opacity': 0.8 } },
      { id: 'contour-casing', type: 'line', source: 'contours', 'source-layer': 'contour',
        layout: { 'line-join': 'round' },
        paint: { 'line-color': '#1a1206', 'line-blur': 0.5,
          'line-width': ['interpolate', ['linear'], ['zoom'], 12, ['match', ['get', 'idx'], 1, 2.0, 1.2], 15, ['match', ['get', 'idx'], 1, 3.0, 1.8], 18, ['match', ['get', 'idx'], 1, 4.0, 2.5], 20, ['match', ['get', 'idx'], 1, 4.8, 2.9]] } },
      { id: 'contour-minor', type: 'line', source: 'contours', 'source-layer': 'contour', filter: ['==', ['get', 'idx'], 0],
        paint: { 'line-color': '#ff8a1c', 'line-width': ['interpolate', ['linear'], ['zoom'], 12, 0.4, 15, 0.8, 18, 1.3, 20, 1.6] } },
      // slope tint sits above the faint 10 m contours (so they don't slice it into stripes) and below the 50 m lines
      { id: 'slope', type: 'raster', source: 'slope', minzoom: 13, layout: { visibility: 'none' }, paint: { 'raster-fade-duration': 0, 'raster-resampling': 'linear' } },
      { id: 'contour-index', type: 'line', source: 'contours', 'source-layer': 'contour', filter: ['==', ['get', 'idx'], 1],
        paint: { 'line-color': '#ff8a1c', 'line-width': ['interpolate', ['linear'], ['zoom'], 12, 1.0, 15, 1.8, 18, 2.6, 20, 3.2] } },
      { id: 'contour-label', type: 'symbol', source: 'contours', 'source-layer': 'contour',
        filter: ['any', ['==', ['get', 'idx'], 1], ['>=', ['zoom'], 17]],
        layout: { 'symbol-placement': 'line', 'text-field': ['to-string', ['get', 'ele']], 'text-font': ['Noto Sans Regular'],
          'text-size': ['interpolate', ['linear'], ['zoom'], 13, 10, 18, 13, 20, 15], 'symbol-spacing': 260,
          'text-max-angle': 35, 'text-keep-upright': true, 'text-padding': 2 },
        paint: { 'text-color': '#1a1206', 'text-halo-color': '#fffdf5', 'text-halo-width': 1.8 } },
      // ---- OpenStreetMap lifts & runs (toggle)
      { id: 'skiarea-casing', type: 'line', source: 'osm', filter: ['==', ['get', 'kind'], 'ski_area'], layout: { visibility: 'none', 'line-cap': 'round', 'line-join': 'round' },
        paint: { 'line-color': '#ffffff', 'line-width': 6, 'line-dasharray': [0, 2], 'line-opacity': 0.95 } },
      { id: 'skiarea-line', type: 'line', source: 'osm', filter: ['==', ['get', 'kind'], 'ski_area'], layout: { visibility: 'none', 'line-cap': 'round', 'line-join': 'round' },
        paint: { 'line-color': '#0b2545', 'line-width': 3.6, 'line-dasharray': [0, 3.333] } },
      { id: 'osm-run-area', type: 'fill', source: 'osm', filter: ['==', ['get', 'kind'], 'run_area'],
        paint: { 'fill-color': RUN_COLOR, 'fill-opacity': 0.12 } },
      { id: 'osm-run-casing', type: 'line', source: 'osm', filter: ['in', ['get', 'kind'], ['literal', ['run', 'run_area']]],
        layout: { 'line-join': 'round', 'line-cap': 'round' },
        paint: { 'line-color': '#ffffff', 'line-opacity': 0.9, 'line-width': ['interpolate', ['linear'], ['zoom'], 12, 3, 15, 5, 18, 7.5, 20, 9] } },
      { id: 'osm-run', type: 'line', source: 'osm', filter: ['all', ['in', ['get', 'kind'], ['literal', ['run', 'run_area']]], ['!=', ['get', 'difficulty'], 'unknown'], ['!', ['to-boolean', ['get', 'road']]]],
        layout: { 'line-join': 'round', 'line-cap': 'round' },
        paint: { 'line-color': RUN_COLOR, 'line-width': ['interpolate', ['linear'], ['zoom'], 12, 1.4, 15, 2.6, 18, 4, 20, 5] } },
      { id: 'osm-run-unknown', type: 'line', source: 'osm', filter: ['all', ['in', ['get', 'kind'], ['literal', ['run', 'run_area']]], ['==', ['get', 'difficulty'], 'unknown']],
        layout: { 'line-join': 'round', 'line-cap': 'round' },
        paint: { 'line-color': '#6e6e6e', 'line-width': ['interpolate', ['linear'], ['zoom'], 12, 1.4, 15, 2.6, 18, 4, 20, 5] } },
      // ski roads / cat tracks (OSM piste:type=connection): dashed, so they don't read as runs
      { id: 'osm-road-casing', type: 'line', source: 'osm', minzoom: 13, filter: ['==', ['get', 'kind'], 'connection'],
        layout: { 'line-join': 'round' },
        paint: { 'line-color': '#ffffff', 'line-opacity': 0.85, 'line-width': ['interpolate', ['linear'], ['zoom'], 13, 2.5, 18, 5.5, 20, 7] } },
      { id: 'osm-road', type: 'line', source: 'osm', filter: ['any', ['==', ['get', 'kind'], 'connection'], ['to-boolean', ['get', 'road']]],
        layout: { 'line-join': 'round' },
        paint: { 'line-color': ['case', ['to-boolean', ['get', 'road']], RUN_COLOR, '#222222'], 'line-width': ['interpolate', ['linear'], ['zoom'], 13, 1.2, 18, 2.6, 20, 3.2], 'line-dasharray': [2.5, 1.5] } },
      { id: 'osm-lift-casing', type: 'line', source: 'osm', filter: ['==', ['get', 'kind'], 'lift'],
        layout: { 'line-cap': 'round' },
        paint: { 'line-color': '#1a1206', 'line-opacity': 0.9, 'line-width': ['interpolate', ['linear'], ['zoom'], 12, 3.2, 15, 5, 18, 7, 20, 8] } },
      { id: 'osm-lift', type: 'line', source: 'osm', filter: ['==', ['get', 'kind'], 'lift'],
        layout: { 'line-cap': 'round' },
        paint: { 'line-color': LIFT_COLOR, 'line-width': ['interpolate', ['linear'], ['zoom'], 12, 1.6, 15, 2.6, 18, 3.8, 20, 4.5] } },
      { id: 'osm-lift-end', type: 'circle', source: 'osm', minzoom: 13, filter: ['==', ['get', 'kind'], 'lift_end'],
        paint: { 'circle-radius': ['interpolate', ['linear'], ['zoom'], 13, 3, 16, 5, 20, 7], 'circle-color': LIFT_COLOR,
          'circle-stroke-color': '#1a1206', 'circle-stroke-width': ['interpolate', ['linear'], ['zoom'], 13, 1.5, 18, 2.5] } },
      { id: 'osm-run-label', type: 'symbol', source: 'osm', minzoom: 13.5, filter: ['all', ['in', ['get', 'kind'], ['literal', ['run', 'run_area']]], ['!=', ['get', 'name'], '']],
        layout: { 'symbol-placement': 'line', 'text-field': ['get', 'name'], 'text-font': ['Noto Sans Regular'],
          'text-size': ['interpolate', ['linear'], ['zoom'], 13.5, 11.5, 18, 14.5, 20, 16], 'symbol-spacing': 260, 'text-max-angle': 40, 'text-keep-upright': true, 'text-padding': 1 },
        paint: { 'text-color': RUN_COLOR, 'text-halo-color': '#ffffff', 'text-halo-width': 2.4 } },
      { id: 'osm-lift-label', type: 'symbol', source: 'osm', minzoom: 13, filter: ['all', ['==', ['get', 'kind'], 'lift'], ['!=', ['get', 'name'], '']],
        layout: { 'symbol-placement': 'line', 'text-field': ['get', 'name'], 'text-font': ['Noto Sans Regular'],
          'text-size': ['interpolate', ['linear'], ['zoom'], 13, 12, 18, 15, 20, 17], 'symbol-spacing': 400, 'text-max-angle': 30, 'text-keep-upright': true, 'text-offset': [0, -1] },
        paint: { 'text-color': '#1a1206', 'text-halo-color': '#ffe14d', 'text-halo-width': 2.4 } },
      // outlined zones: outline only, with a very faint fill (so the slope overlay stays readable) that makes the inside tappable;
      // solid = traced from OSM runs, dashed + "(estimate)" = read off a trail map
      { id: 'guide-zone-fill', type: 'fill', source: 'guide', minzoom: 12, filter: ['==', ['geometry-type'], 'Polygon'],
        paint: { 'fill-color': GUIDE_COLOR, 'fill-opacity': 0.06 } },
      { id: 'guide-zone-line', type: 'line', source: 'guide', minzoom: 12, filter: ['all', ['==', ['geometry-type'], 'Polygon'], ['!', ['get', 'estimate']]],
        layout: { 'line-join': 'round' }, paint: { 'line-color': GUIDE_COLOR, 'line-width': ['interpolate', ['linear'], ['zoom'], 12, 1.2, 16, 2.4] } },
      { id: 'guide-zone-dash', type: 'line', source: 'guide', minzoom: 12, filter: ['all', ['==', ['geometry-type'], 'Polygon'], ['get', 'estimate']],
        layout: { 'line-join': 'round' }, paint: { 'line-color': GUIDE_COLOR, 'line-width': ['interpolate', ['linear'], ['zoom'], 12, 1.2, 16, 2.4], 'line-dasharray': [2.5, 1.8] } },
      { id: 'guide-zone-label', type: 'symbol', source: 'guide', minzoom: 14, filter: ['==', ['geometry-type'], 'Polygon'],
        layout: { 'text-field': ['concat', ['match', ['get', 'kind'], 'nogo', 'NO-GO: ', ''], ['get', 'name'], ['case', ['get', 'estimate'], ' (estimate)', '']],
          'text-font': ['Noto Sans Regular'], 'text-size': ['interpolate', ['linear'], ['zoom'], 14, 11, 18, 14], 'text-max-width': 10, 'text-optional': true },
        paint: { 'text-color': GUIDE_COLOR, 'text-halo-color': '#ffffff', 'text-halo-width': 2 } },
      { id: 'guide-pt', type: 'circle', source: 'guide', minzoom: 12, filter: ['all', ['==', ['geometry-type'], 'Point'], ['!=', ['get', 'kind'], 'gate']],
        paint: { 'circle-radius': ['interpolate', ['linear'], ['zoom'], 12, 4, 16, 7], 'circle-color': GUIDE_COLOR,
          'circle-stroke-color': '#ffffff', 'circle-stroke-width': 2 } },
      { id: 'guide-label', type: 'symbol', source: 'guide', minzoom: 13, filter: ['all', ['==', ['geometry-type'], 'Point'], ['!=', ['get', 'kind'], 'gate']],
        layout: { 'text-field': ['concat', ['match', ['get', 'kind'], 'gate', 'GATE: ', 'nogo', 'NO-GO: ', ''], ['get', 'name']],
          'text-font': ['Noto Sans Regular'], 'text-size': ['interpolate', ['linear'], ['zoom'], 13, 11, 18, 14],
          'text-anchor': 'left', 'text-offset': [0.9, 0], 'text-max-width': 12, 'text-optional': true },
        paint: { 'text-color': GUIDE_COLOR, 'text-halo-color': '#ffffff', 'text-halo-width': 2 } },
      // gates: a distinct gate sign, shown from zoom 11 and placed ahead of other labels
      { id: 'guide-gate', type: 'symbol', source: 'guide', minzoom: 11, filter: ['all', ['==', ['geometry-type'], 'Point'], ['==', ['get', 'kind'], 'gate']],
        layout: { 'icon-image': 'gate-ic', 'icon-size': ['interpolate', ['linear'], ['zoom'], 11, 0.75, 15, 1], 'icon-allow-overlap': true, 'icon-ignore-placement': true,
          'text-field': ['concat', 'GATE: ', ['get', 'name']], 'text-font': ['Noto Sans Regular'], 'text-size': ['interpolate', ['linear'], ['zoom'], 11, 12, 18, 15],
          'text-anchor': 'left', 'text-offset': [1.3, 0], 'text-max-width': 12, 'text-optional': true, 'symbol-sort-key': 0 },
        paint: { 'text-color': '#8a3f00', 'text-halo-color': '#ffffff', 'text-halo-width': 2.6 } },
      { id: 'acc-fill', type: 'fill', source: 'acc', paint: { 'fill-color': '#1a73e8', 'fill-opacity': 0.15 } },
      { id: 'acc-line', type: 'line', source: 'acc', paint: { 'line-color': '#1a73e8', 'line-width': 1.2, 'line-opacity': 0.7 } },
      { id: 'lines-casing', type: 'line', source: 'lines', layout: { 'line-cap': 'round', 'line-join': 'round' }, paint: { 'line-color': '#ffffff', 'line-width': 6.5 } },
      { id: 'lines', type: 'line', source: 'lines', layout: { 'line-cap': 'round', 'line-join': 'round' }, paint: { 'line-color': ['coalesce', ['get', 'color'], '#e6007e'], 'line-width': 3.5 } },
      { id: 'track-casing', type: 'line', source: 'track', layout: { 'line-cap': 'round', 'line-join': 'round' }, paint: { 'line-color': '#ffffff', 'line-width': 5.5, 'line-opacity': 0.9 } },
      { id: 'track', type: 'line', source: 'track', layout: { 'line-cap': 'round', 'line-join': 'round' }, paint: { 'line-color': '#ff6a00', 'line-width': 3 } },
      { id: 'draft-line', type: 'line', source: 'draft', paint: { 'line-color': '#e6007e', 'line-width': 3, 'line-dasharray': [2, 1] } },
      { id: 'draft-pts', type: 'circle', source: 'draft', filter: ['==', ['geometry-type'], 'Point'], paint: { 'circle-radius': 5, 'circle-color': '#fff', 'circle-stroke-color': '#e6007e', 'circle-stroke-width': 2 } },
    ],
  };
}

// Keep the slope legend just below the top bar, however many rows the bar wraps to.
function placeLegend() {
  const lg = document.getElementById('slopelegend'); if (lg.hidden) return;
  lg.style.top = Math.round(document.getElementById('topbar').getBoundingClientRect().bottom + 6) + 'px';
}
addEventListener('resize', placeLegend);
function applyMode() {
  const sat = mode !== 'terrain';
  const showContours = mode !== 'satellite';
  map.setLayoutProperty('photo', 'visibility', sat ? 'visible' : 'none');
  map.setLayoutProperty('hillshade', 'visibility', sat ? 'none' : 'visible');
  map.setLayoutProperty('relief', 'visibility', 'none');  // colour-by-elevation tint retired for the pale topo look (tiles stay stored)
  for (const id of ['contour-casing', 'contour-minor', 'contour-index', 'contour-label']) map.setLayoutProperty(id, 'visibility', showContours ? 'visible' : 'none');
  for (const id of OSM_LAYERS) map.setLayoutProperty(id, 'visibility', showOsm ? 'visible' : 'none');
  document.getElementById('btn-osm').classList.toggle('on', showOsm);
  for (const id of GUIDE_LAYERS) map.setLayoutProperty(id, 'visibility', showGuide ? 'visible' : 'none');
  for (const id of SKIAREA_LAYERS) map.setLayoutProperty(id, 'visibility', showSkiArea ? 'visible' : 'none');
  document.getElementById('btn-skiarea').classList.toggle('on', showSkiArea);
  LS.setItem('skiarea', showSkiArea ? '1' : '0');
  document.getElementById('btn-guide').classList.toggle('on', showGuide);
  LS.setItem('guide', showGuide ? '1' : '0');
  LS.setItem('osm', showOsm ? '1' : '0');
  map.setLayoutProperty('slope', 'visibility', showSlope ? 'visible' : 'none');
  document.getElementById('btn-slope').classList.toggle('on', showSlope);
  document.getElementById('slopelegend').hidden = !showSlope;
  placeLegend();
  LS.setItem('slope', showSlope ? '1' : '0');
  // Lifts are yellow, but the 30-35° slope band is yellow too, so lifts go white while shading is on
  const lc = showSlope ? '#ffffff' : LIFT_COLOR;
  map.setPaintProperty('osm-lift', 'line-color', lc);
  map.setPaintProperty('osm-lift-end', 'circle-color', lc);
  map.setPaintProperty('osm-lift-label', 'text-halo-color', showSlope ? '#ffffff' : '#ffe14d');
  const op = mode === 'blend' ? contourOpacity / 100 : 1;
  map.setPaintProperty('contour-minor', 'line-color', contourColor());
  map.setPaintProperty('contour-index', 'line-color', indexColor());
  const terr = mode === 'terrain';
  map.setPaintProperty('contour-casing', 'line-color', casingColor());
  map.setPaintProperty('contour-casing', 'line-opacity', op * (terr ? 0.55 : 0.6));
  map.setPaintProperty('contour-minor', 'line-opacity', op * (terr ? 0.85 : 0.8));
  map.setPaintProperty('contour-index', 'line-opacity', op);
  map.setPaintProperty('contour-label', 'text-opacity', op);
  document.querySelectorAll('#layerseg button').forEach(b => b.classList.toggle('on', b.dataset.layer === mode));
  document.getElementById('blendrow').style.display = mode === 'blend' ? 'flex' : 'none';
  LS.setItem('mode', mode);
  // Dark map: dimmer pixels use less power on iPhone OLED screens; also easier on the eyes at dusk.
  map.setPaintProperty('bg', 'background-color', darkMap ? '#1b1f24' : '#f3f1ea');
  map.setPaintProperty('photo', 'raster-brightness-max', darkMap ? 0.5 : 1);
  map.setPaintProperty('hillshade', 'raster-brightness-min', darkMap ? 0 : 0.5);
  map.setPaintProperty('hillshade', 'raster-brightness-max', darkMap ? 0.4 : 1);
  map.setPaintProperty('hillshade', 'raster-opacity', darkMap ? 1 : 0.7);
  map.setPaintProperty('skiarea-line', 'line-color', darkMap ? '#ffffff' : '#0b2545');   // navy dots vanish on the dark map
  map.setPaintProperty('skiarea-casing', 'line-color', darkMap ? '#0b2545' : '#ffffff');
  document.getElementById('btn-dark').classList.toggle('on', darkMap); LS.setItem('dark', darkMap ? '1' : '0');
  document.getElementById('btn-saver').classList.toggle('on', batterySaver); document.body.classList.toggle('saver', batterySaver); LS.setItem('saver', batterySaver ? '1' : '0');
}

/* ------------------------------------------------------------ tile lists */
function areaUrls(area) {
  const urls = [];
  for (const [name, L] of Object.entries(area.layers)) {
    const tpl = name === 'contours' ? BASE + L.url : L.url;
    for (const [z, y, x0, x1] of L.runs) for (let x = x0; x <= x1; x++) urls.push(tpl.replace('{z}', z).replace('{x}', x).replace('{y}', y));
  }
  for (const f of area.files || []) urls.push(BASE + f);
  for (const u of overviewUrls()) urls.push(u);
  return urls;
}
/* Low-zoom photo and shaded-relief tiles for the opening fly-in: all Japan at z5, central Honshu at z6, the
   Hakuba to Myoko corridor at z7 to z9, the resorts at z10. Shared by every area download (stored once), and
   fetched in the background on launch, so the fly-in isn't grey even offline. */
const OV_BOXES = [[5, 128.0, 30.0, 146.5, 46.0], [6, 132.0, 33.0, 142.0, 40.0], [7, 137.3, 36.3, 138.7, 37.3], [8, 137.3, 36.3, 138.7, 37.3], [9, 137.3, 36.3, 138.7, 37.3], [10, 137.7, 36.6, 138.35, 37.05]];
let _ov = null;
function overviewUrls() {
  if (_ov) return _ov;
  const tx = (lon, z) => Math.floor((lon + 180) / 360 * 2 ** z);
  const ty = (lat, z) => { const r = lat * Math.PI / 180; return Math.floor((1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2 * 2 ** z); };
  _ov = [];
  for (const [z, w, so, e, n] of OV_BOXES) for (let x = tx(w, z); x <= tx(e, z); x++) for (let y = ty(n, z); y <= ty(so, z); y++)
    for (const [lay, ext] of [['seamlessphoto', 'jpg'], ['hillshademap', 'png']]) _ov.push(`${GSI}/${lay}/${z}/${x}/${y}.${ext}`);
  return _ov;
}
async function prefetchOverview(limitMs) {
  // Store any overview tile not yet stored. With limitMs, give up waiting after that long (the rest carries on).
  if (!navigator.onLine) return;
  const todo = await missingOf(overviewUrls()); if (!todo.length) return;
  const fc = await caches.open(FILE_CACHE), old = await oldCache();
  let i = 0;
  const worker = async () => { while (i < todo.length) { const u = todo[i++]; try { await getFile(u, fc, old); } catch (e) { if (e && e.name === 'QuotaExceededError') return; } } };
  const all = Promise.all(Array.from({ length: DL_CONCURRENCY }, worker));
  if (limitMs) await Promise.race([all, sleep(limitMs)]); else await all;
}

/* ------------------------------------------------------------ tile store
   Map tiles live in one IndexedDB database, 'skimap-tiles2': store 'tiles' holds one record per tile, its bytes as an
   ArrayBuffer (key 'layer/z/x/y'; an empty buffer = the source has no tile there), and store 'done' holds one small
   record per area and block of 16 x 16 tiles (8 x 8 from z17), written in the same transaction as that block's tiles,
   so a block is stored whole or not at all. Checks count the 'done' records (about 800), never the tiles; tiles shared
   by two areas are stored once. One database is one file set for the phone to open, not 33,000 files.
   Older stores, still read until an area is repacked:
   - tiles-v1 (builds before 17 Dec 2026): one Cache Storage entry per tile. Slow for iOS to open with every area stored.
   - database 'skimap-tiles', store 'bundles' (build 20261217022529 only): a block's tiles end to end in one Blob. iPhone failed to read some tiles
     back from those Blobs [?], so maps came out patchy (blurry squares, missing contours) even online.
   Download / resume repacks an area: each tile comes from the new store, an old store (if it reads back) or the
   network, and the old copy is removed once its block is written. The old Cache Storage store is deleted when no
   area needs it. */
const FILE_CACHE = 'files-v2';   // small files, one entry each: lifts & runs, trail map pages, overview tiles
const OLD_CACHE = TILE_CACHE;    // the old per-tile Cache Storage store
function tileOf(u) {
  let m = u.startsWith(GSI) && /\/xyz\/([^/]+)\/(\d+)\/(\d+)\/(\d+)\.\w+$/.exec(u);
  if (m) return { layer: m[1], z: +m[2], x: +m[3], y: +m[4] };
  m = /\/data\/contours\/(\d+)\/(\d+)\/(\d+)\.pbf$/.exec(u);
  return m ? { layer: 'contours', z: +m[1], x: +m[2], y: +m[3] } : null;
}
function blockOf(t) { const s = t.z >= 17 ? 3 : 4, w = 1 << s; return { key: `${t.layer}|${t.z}|${t.x >> s}|${t.y >> s}`, slot: (t.x & (w - 1)) + (t.y & (w - 1)) * w, n: w * w }; }
const tileKey = (t) => `${t.layer}/${t.z}/${t.x}/${t.y}`;
/* Is a tile's data whole? A PNG must end with its IEND chunk, a JPEG with its end marker, a contour file must parse as
   protobuf to its last byte. A tile cut short or emptied still counts as "stored", but the map can't draw it and falls
   back to the blurry lower-zoom tile (hillshade) or loses the 10 m contours: a sharp seam across the map. Every tile in
   the five areas exists at the source (measured), so an empty record is damage, except DEM gaps outside laser coverage. */
const MAY_BE_EMPTY = new Set(['dem5a_png', 'dem_png']);
function pbfWhole(b) {
  const n = b.length; let i = 0;
  const vint = () => { let v = 0, m = 1, c; do { if (i >= n || m > 2 ** 56) throw 0; c = b[i++]; v += (c & 127) * m; m *= 128; } while (c & 128); return v; };
  try {
    while (i < n) { const key = vint(), wt = key % 8; if (key < 8) return false;
      if (wt === 0) vint(); else if (wt === 2) { const len = vint(); i += len; } else if (wt === 1) i += 8; else if (wt === 5) i += 4; else return false;
      if (i > n) return false; }
    return true;
  } catch (e) { return false; }
}
function tileWhole(layer, buf) {
  if (!(buf instanceof ArrayBuffer)) return false;
  const b = new Uint8Array(buf), n = b.length;
  if (!n) return MAY_BE_EMPTY.has(layer);
  if (layer === 'contours') return pbfWhole(b);
  if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return n > 20 && b[n - 8] === 0x49 && b[n - 7] === 0x45 && b[n - 6] === 0x4e && b[n - 5] === 0x44;
  if (b[0] === 0xff && b[1] === 0xd8) { for (let j = n - 1; j >= Math.max(3, n - 32); j--) if (b[j - 1] === 0xff && b[j] === 0xd9) return true; return false; }
  return false;
}
const keyLayer = (k) => k.slice(0, k.indexOf('/'));
const tdb = (() => {
  // A new database, not an upgrade of the old one: an old service worker still holding the old database open would
  // block an upgrade, and with it every tile, until it let go.
  let dbp, v1p;
  const open = () => dbp || (dbp = new Promise((res, rej) => {
    const r = indexedDB.open('skimap-tiles2', 1);
    r.onupgradeneeded = () => { const db = r.result; db.createObjectStore('tiles'); db.createObjectStore('done', { keyPath: 'id' }); };   // same in sw.js
    r.onsuccess = () => { const db = r.result; db.onversionchange = () => { db.close(); dbp = null; }; res(db); };
    r.onerror = () => { dbp = null; rej(r.error); };
  }));
  // The old-format database (build 20261217022529), opened at whatever version it has, never created or upgraded.
  const openV1 = () => v1p || (v1p = new Promise((res) => {
    let r; try { r = indexedDB.open('skimap-tiles'); } catch (e) { return res(null); }
    r.onupgradeneeded = () => { try { r.transaction.abort(); } catch (e) {} };   // not on this phone: don't create it
    r.onsuccess = () => { const db = r.result; db.onversionchange = () => { db.close(); v1p = null; };
      if (!db.objectStoreNames.contains('bundles')) { db.close(); return res(null); } res(db); };
    r.onerror = () => res(null);
  }));
  const txRun = (db, stores, mode, fn) => new Promise((res, rej) => {
    const t = db.transaction(stores, mode); const q = fn(t);
    t.oncomplete = () => res(q instanceof IDBRequest ? q.result : q);
    t.onerror = t.onabort = (e) => { e && e.preventDefault && e.preventDefault(); rej(t.error || (q instanceof IDBRequest && q.error) || new Error('storage write failed')); }; });
  // fn gets the transaction; its return value (an IDBRequest's result, or anything filled in by the time the
  // transaction completes) is what the promise gives.
  const run = async (stores, mode, fn) => txRun(await open(), stores, mode, fn);
  const runV1 = async (mode, fn, none) => { const db = await openV1(); return db ? txRun(db, 'bundles', mode, fn) : none; };
  return {
    doneKeys: () => run('done', 'readonly', t => t.objectStore('done').getAllKeys()),
    v1Keys: () => runV1('readonly', t => t.objectStore('bundles').getAllKeys(), []),
    v1Get: (id) => runV1('readonly', t => t.objectStore('bundles').get(id), undefined),
    v1Del: (range) => runV1('readwrite', t => t.objectStore('bundles').delete(range), undefined),
    getTiles: (keys) => run('tiles', 'readonly', t => { const s = t.objectStore('tiles'), out = new Array(keys.length);
      keys.forEach((k, i) => { s.get(k).onsuccess = (e) => { out[i] = e.target.result; }; }); return out; }),
    hasTiles: (keys) => run('tiles', 'readonly', t => { const s = t.objectStore('tiles'), out = new Array(keys.length);
      keys.forEach((k, i) => { s.count(k).onsuccess = (e) => { out[i] = e.target.result > 0; }; }); return out; }),
    delTiles: (keys) => run('tiles', 'readwrite', t => { const s = t.objectStore('tiles'); for (const k of keys) s.delete(k); }),
    // One block: its new tiles and its 'done' record in one step. Then its old-format bundle, if any, goes.
    putBlock: async (id, entries) => { await run(['tiles', 'done'], 'readwrite', t => { const s = t.objectStore('tiles');
      for (const [k, buf] of entries) s.put(buf, k); t.objectStore('done').put({ id, at: Date.now() }); });
      await runV1('readwrite', t => t.objectStore('bundles').delete(id)).catch(() => {}); },
    delDone: (id) => run('done', 'readwrite', t => t.objectStore('done').delete(id)),
    delArea: async (id, tileKeys) => { const r = IDBKeyRange.bound(id + '|', id + '|\uffff');
      await run(['tiles', 'done'], 'readwrite', t => { t.objectStore('done').delete(r); const s = t.objectStore('tiles'); for (const k of tileKeys) s.delete(k); });
      await runV1('readwrite', t => t.objectStore('bundles').delete(r)).catch(() => {}); },
    // Once no old-format bundle is left, remove the old database (it waits until nothing holds it open).
    dropV1: async () => { const db = await openV1(); if (!db) return; db.close(); v1p = Promise.resolve(null); try { indexedDB.deleteDatabase('skimap-tiles'); } catch (e) {} },
  };
})();
let doneKeys = null, v1Keys = new Set();   // stored blocks; old-format bundles still on the phone
async function storedBlocks(fresh) {
  if (!doneKeys || fresh) { const [d, v] = await Promise.all([tdb.doneKeys(), tdb.v1Keys()]); doneKeys = new Set(d); v1Keys = new Set(v); }
  return doneKeys;
}
const tellSW = () => { try { navigator.serviceWorker && navigator.serviceWorker.controller && navigator.serviceWorker.controller.postMessage('bundles'); } catch (e) {} };
let _old;   // the old Cache Storage store, if this phone still has it (null once deleted)
async function oldCache() { if (_old === undefined) _old = (await caches.has(OLD_CACHE).catch(() => false)) ? await caches.open(OLD_CACHE) : null; return _old; }
// An area's tiles grouped by block (fixed per build), and its small files (trail map pages are added at launch).
const _blocks = {};
function areaBlocks(area) {
  if (_blocks[area.id]) return _blocks[area.id];
  const m = new Map();
  for (const [name, L] of Object.entries(area.layers)) {
    const tpl = name === 'contours' ? BASE + L.url : L.url;
    for (const [z, y, x0, x1] of L.runs) for (let x = x0; x <= x1; x++) {
      const u = tpl.replace('{z}', z).replace('{x}', x).replace('{y}', y), t = tileOf(u), b = blockOf(t);
      let B = m.get(b.key); if (!B) m.set(b.key, B = { id: area.id + '|' + b.key, key: b.key, layer: name, tiles: [] });
      B.tiles.push([b.slot, u, tileKey(t)]);
    }
  }
  const blocks = [...m.values()];
  return _blocks[area.id] = { blocks, ntiles: blocks.reduce((s, B) => s + B.tiles.length, 0) };
}
const areaFiles = (area) => [...(area.files || []).map(f => BASE + f), ...overviewUrls()];
const isLegacy = (area, rec) => !!(rec && rec.legacy) || [...v1Keys].some(k => k.startsWith(area.id + '|'));
// A tile from an old-format bundle of any area, read in full (null if there's none or it won't read back).
const _v1 = new Map();
async function tileFromV1(u) {
  const b = blockOf(tileOf(u));
  for (const a of MANIFEST.areas) {
    const id = a.id + '|' + b.key; if (!v1Keys.has(id)) continue;
    try {
      let r = _v1.get(id); if (!r) { r = await tdb.v1Get(id); _v1.set(id, r); if (_v1.size > 6) _v1.delete(_v1.keys().next().value); }
      if (!r) continue;
      const off = r.idx[b.slot * 2], len = r.idx[b.slot * 2 + 1]; if (len < 0) continue;
      const buf = await r.blob.slice(off, off + len).arrayBuffer();
      if (buf.byteLength === len) return buf;
    } catch (e) { _v1.delete(id); }
  }
  return null;
}
// Downloads: a few at a time across everything, polite to GSI.
let netFree = DL_CONCURRENCY; const netWait = [];
async function netFetch(u) {
  while (netFree <= 0) await new Promise(r => netWait.push(r));
  netFree--;
  try { return await fetch(u, { mode: 'cors', cache: 'no-store' }); } finally { netFree++; const w = netWait.shift(); w && w(); }
}
// One tile's bytes (an empty buffer: the source has no tile there), or null if it couldn't be had.
async function getTile(u, old) {
  const layer = tileOf(u).layer, whole = (b) => tileWhole(layer, b);   // nothing damaged is stored, from any source
  const b = await tileFromV1(u); if (b && whole(b)) return b;
  if (old) { try { const r = await old.match(u); if (r && r.headers.get('x-empty') !== '1') { const buf = await r.arrayBuffer(); if (buf.byteLength && whole(buf)) return buf; } } catch (e) {} }
  for (let attempt = 0; attempt < 3 && !(dlAbort && dlAbort.stop); attempt++) {
    try {
      const r = await netFetch(u);   // cache 'no-store': the service worker passes it to the network, never a stored copy
      if (r.ok) { const buf = await r.arrayBuffer(); if (whole(buf)) return buf; }
      else if (r.status === 404 && MAY_BE_EMPTY.has(layer)) return new ArrayBuffer(0);   // no DEM here (outside DEM5A coverage)
    } catch (e) {}
    await sleep(800 * (attempt + 1));
  }
  return null;
}
// One small file into the file store; from the old store if it's there, else the network.
async function getFile(u, fc, old) {
  let r = null;
  if (old) { try { r = await old.match(u); } catch (e) {} }
  if (!r) {
    for (let attempt = 0; attempt < 3 && !r && !(dlAbort && dlAbort.stop); attempt++) {
      try { const n = await netFetch(u);
        if (n.ok) r = new Response(await n.blob(), { headers: { 'Content-Type': n.headers.get('Content-Type') || '' } });
        else if (n.status === 404) r = new Response('', { headers: { 'x-empty': '1' } });
      } catch (e) {}
      if (!r) await sleep(800 * (attempt + 1));
    }
  }
  if (!r) return false;
  await fc.put(u, r); knownStored.add(u); return true;
}
// Fetch every tile of one block not already stored (another area may share it), then store them in one step.
async function buildBlock(B, old, onTile) {
  // Tiles already stored (another area may share them) are skipped only if they are whole: a damaged one is fetched again.
  const keys = B.tiles.map(t => t[2]), have = (await tdb.getTiles(keys)).map((v, i) => tileWhole(keyLayer(keys[i]), v));
  const todo = B.tiles.filter((t, i) => !have[i]); onTile(B.tiles.length - todo.length);
  const got = new Array(todo.length); let k = 0, bad = 0;
  const w = async () => { while (k < todo.length && !dlAbort.stop) { const j = k++; const buf = await getTile(todo[j][1], old); if (buf) { got[j] = buf; onTile(1); } else bad++; } };
  await Promise.all(Array.from({ length: DL_CONCURRENCY }, w));
  const n = got.filter(Boolean).length;
  if (bad || n < todo.length) { onTile(-(n + B.tiles.length - todo.length)); return { ok: false, bad: todo.length - n }; }
  await tdb.putBlock(B.id, todo.map((t, j) => [t[2], got[j]]));
  doneKeys.add(B.id); v1Keys.delete(B.id); _v1.delete(B.id); tellSW();
  if (old) await Promise.all(B.tiles.map(([, u]) => old.delete(u).catch(() => {})));   // free the space the old copy used
  return { ok: true, bytes: got.reduce((s, b) => s + b.byteLength, 0) };
}
const fmtMB = b => b >= 1e9 ? (b / 1e9 >= 10 ? Math.round(b / 1e9) : (b / 1e9).toFixed(1)) + ' GB' : (b / 1e6 >= 100 ? Math.round(b / 1e6) : (b / 1e6).toFixed(1)) + ' MB';

/* ------------------------------------------------------------ storage panel / downloader */
let dlAbort = null;
const areaState = {};   // id -> {total, present, missing, bytes, checked, downloading, done}

async function storedRecord(id) { return (await idb.get('areas', id)) || { id, selected: false, bytes: 0, downloaded: false }; }

async function checkArea(area, onProgress) {
  // Tiles: which of the area's bundles are stored (one list read, no per-tile lookups). Files: one lookup each.
  const keys = await storedBlocks(true), { blocks, ntiles } = areaBlocks(area);
  const missBlocks = blocks.filter(B => !keys.has(B.id)), files = areaFiles(area);
  const missFiles = await missingOf(files, onProgress);
  const total = ntiles + files.length, missing = missBlocks.reduce((s, B) => s + B.tiles.length, 0) + missFiles.length, present = total - missing;
  const rec = await storedRecord(area.id);
  if (rec.legacy && !missing) rec.legacy = false;   // repacked
  // Update the record in place: a download running at the same time holds this object and must see the same one.
  Object.assign(areaState[area.id] ||= {}, { total, present, missing, checked: Date.now(), wanted: !!(rec.downloaded || rec.selected), legacy: !!missing && isLegacy(area, rec) });
  rec.lastCheck = { present, total, at: Date.now() }; await idb.put('areas', rec);
  return { present, total, missing, missBlocks, missFiles };
}

/* Which small files are stored: one lookup per file (a few hundred). Files seen stored in this session are remembered
   (knownStored) so repeat checks are quick; Self-check forgets them and looks again. */
const knownStored = new Set();
async function missingOf(urls, onProgress, fresh = false) {
  const c = await caches.open(FILE_CACHE); const missing = []; let i = 0, done = 0;
  const worker = async () => {
    while (i < urls.length) {
      const u = urls[i++];
      if (!fresh && knownStored.has(u)) { done++; continue; }
      let hit = null; try { hit = await c.match(u); } catch (e) {}
      if (hit) knownStored.add(u); else { knownStored.delete(u); missing.push(u); }
      if ((++done & 63) === 0 && onProgress) onProgress(done, urls.length);
    }
  };
  await Promise.all(Array.from({ length: 16 }, worker));
  return missing;
}

let checking = null;
async function checkAll() {
  if (checking) return checking;
  checking = (async () => {
    const n = MANIFEST.areas.length;
    for (const [k, a] of MANIFEST.areas.entries()) await checkArea(a, (d, t) => setStatus(`Checking stored files: ${a.name} (${k + 1} of ${n}), ${Math.round(100 * d / t)}%`));
    setStatus('');
    if (!document.getElementById('storage').hidden) await renderStorage();
    updateWarnings();
  })();
  try { await checking; } finally { checking = null; }
}

/* At launch: mark areas stored the old way (once), then count what's stored. Counting reads the list of bundles
   and looks up the few hundred small files, so it is quick however much is stored. The old store isn't touched. */
async function startupCheck() {
  if (!LS.getItem('bundles1')) {
    const old = await oldCache();
    for (const a of MANIFEST.areas) {
      const rec = await storedRecord(a.id);
      if (old && (rec.downloaded || (rec.selected && rec.lastCheck && rec.lastCheck.present > overviewUrls().length + 10))) { rec.legacy = true; await idb.put('areas', rec); }
    }
    LS.setItem('bundles1', '1');
  }
  await checkAll();
  await readBackCheck();
  await dropOldStore();
  // Ask the phone to keep the maps (it may clear unprotected storage when space runs short).
  if ([...Object.values(areaState)].some(st => st.wanted)) try { await navigator.storage?.persist?.(); } catch (e) {}
}
/* "Fully stored" must mean readable. At launch, read a few random tiles of each area back: from the new store for
   stored blocks, and from the old-format Blobs (build 20261217022529) for areas still in that format. Build
   20261217022529 showed "Fully stored" on a phone whose storage held 33 MB of 880 MB: the list of stored blocks
   survived, the tile data didn't read back. An area that fails here says so and is counted as not usable offline. */
async function readBackCheck() {
  for (const a of MANIFEST.areas) {
    const st = areaState[a.id]; if (!st || st.downloading) continue;
    const blocks = areaBlocks(a).blocks, pick = (arr, n) => Array.from({ length: Math.min(n, arr.length) }, () => arr[Math.floor(Math.random() * arr.length)]);
    const done = blocks.filter(B => doneKeys.has(B.id));
    st.unreadable = false;
    if (done.length) {
      const keys = pick(done, 8).map(B => B.tiles[Math.floor(Math.random() * B.tiles.length)][2]);
      try { st.unreadable = (await tdb.getTiles(keys)).some((v, i) => !tileWhole(keyLayer(keys[i]), v)); } catch (e) { st.unreadable = true; }
    }
    const v1 = [...v1Keys].filter(id => id.startsWith(a.id + '|')); st.v1bad = false;
    for (const id of pick(v1, 6)) {
      try { const r = await tdb.v1Get(id); let ok = false;
        for (let i = 0; i < r.idx.length; i += 2) if (r.idx[i + 1] > 0) { ok = (await r.blob.slice(r.idx[i], r.idx[i] + r.idx[i + 1]).arrayBuffer()).byteLength === r.idx[i + 1]; break; }
        if (!ok) throw new Error('short'); }
      catch (e) { st.v1bad = true; break; }
    }
    updateAreaRow(a);
  }
  updateWarnings();
}
// Delete the old per-tile store once no area needs it.
async function dropOldStore() {
  if (!v1Keys.size && !dlAbort) tdb.dropV1().catch(() => {});
  if (!(await oldCache())) return;
  for (const a of MANIFEST.areas) if ((await storedRecord(a.id)).legacy) return;
  if (dlAbort) return;
  _old = null; await caches.delete(OLD_CACHE).catch(() => {});
}

async function downloadAreas(ids) {
  if (dlAbort) return;
  try { if (navigator.storage && navigator.storage.persist) await navigator.storage.persist(); } catch (e) {}
  dlAbort = { stop: false };
  document.getElementById('st-stop').hidden = false;
  document.getElementById('st-download').disabled = true;
  let wake = null; try { wake = await navigator.wakeLock?.request('screen'); } catch (e) {}
  const fc = await caches.open(FILE_CACHE), old = await oldCache();
  try {
    for (const id of ids) {
      const area = MANIFEST.areas.find(a => a.id === id);
      const chk = await checkArea(area, (d, t) => setStatus(`Checking what ${area.name} already has: ${Math.round(100 * d / t)}%`)); setStatus('');
      const rec = await storedRecord(id);
      const st = areaState[id]; st.downloading = true; st.present = chk.present; st.total = chk.total;
      // "downloaded" counts what is in the current store: start again from 0 for an area with nothing in it yet
      // (a repack used to add to the old download's figure, showing about twice the area's size).
      if (!areaBlocks(area).blocks.some(B => doneKeys.has(B.id))) { rec.bytes = 0; await idb.put('areas', rec); }
      let failed = 0, shown = 0;
      const tick = (d) => { st.present += d; if (Math.abs(st.present - shown) >= 32) { shown = st.present; updateAreaRow(area); } };
      // Small files first (lifts & runs, trail map pages, overview tiles).
      let fi = 0;
      const fw = async () => { while (fi < chk.missFiles.length && !dlAbort.stop) { const u = chk.missFiles[fi++];
        try { if (await getFile(u, fc, old)) tick(1); else failed++; } catch (e) { if (e && e.name === 'QuotaExceededError') { dlAbort.full = dlAbort.stop = true; } else failed++; } } };
      await Promise.all(Array.from({ length: DL_CONCURRENCY }, fw));
      // Then the tiles, one bundle at a time per worker (two workers, so small bundles don't leave the network idle).
      let bi = 0;
      const bw = async () => { while (bi < chk.missBlocks.length && !dlAbort.stop) { const B = chk.missBlocks[bi++];
        try { const r = await buildBlock(B, old, tick); if (r.ok) { rec.bytes = (rec.bytes || 0) + r.bytes; await idb.put('areas', rec); } else failed += r.bad; }
        catch (e) { if (e && e.name === 'QuotaExceededError') { dlAbort.full = dlAbort.stop = true; } else throw e; } } };
      await Promise.all([bw(), bw()]);
      st.downloading = false;
      rec.downloaded = true; await idb.put('areas', rec);
      loadOsm();
      await checkArea(area); await readBackCheck(); updateAreaRow(area);
      if (dlAbort.full) { setStatus(`Phone storage is full, so ${area.name} is only partly stored. Free up space (Settings > General > iPhone Storage), then tap Download / resume.`); break; }
      if (dlAbort.stop) break;
      if (failed) setStatus(`${area.name}: ${failed} tiles failed. Tap Download again to retry.`);
    }
  } catch (e) {
    // Never stop silently: say so, and keep what's stored (resume fetches only what's missing).
    setStatus(`Download stopped (${e && e.message || e}). What's stored is kept: tap Download / resume to carry on.`);
  } finally {
    try { wake && wake.release(); } catch (e) {}
    for (const id of ids) if (areaState[id]) areaState[id].downloading = false;
    dlAbort = null;
    document.getElementById('st-stop').hidden = true;
    document.getElementById('st-download').disabled = false;
    await dropOldStore();
    await renderStorage(); updateWarnings();
  }
}

async function deleteArea(id) {
  const area = MANIFEST.areas.find(a => a.id === id);
  if (!confirm(`Delete stored tiles for ${area.name}?`)) return;
  setStatus('Deleting…');
  // Keep every tile and file another area still uses (stored, ticked, or still in an old format).
  await storedBlocks(true);
  const keepT = new Set(), keepF = new Set();
  for (const a of MANIFEST.areas) {
    if (a.id === id) continue; const r = await storedRecord(a.id);
    if (!(r.downloaded || r.selected || isLegacy(a, r))) continue;
    for (const B of areaBlocks(a).blocks) for (const t of B.tiles) keepT.add(t[2]);
    areaFiles(a).forEach(u => keepF.add(u));
  }
  const gone = []; for (const B of areaBlocks(area).blocks) for (const t of B.tiles) if (!keepT.has(t[2])) gone.push(t[2]);
  await tdb.delArea(id, gone); await storedBlocks(true); _v1.clear(); tellSW();
  const fc = await caches.open(FILE_CACHE), old = await oldCache();
  for (const u of areaFiles(area)) if (!keepF.has(u)) { await fc.delete(u); knownStored.delete(u); }
  if (old) for (const u of areaUrls(area)) if (!keepT.has((tileOf(u) && tileKey(tileOf(u))) || '') && !keepF.has(u)) await old.delete(u).catch(() => {});
  const rec = await storedRecord(id); rec.downloaded = false; rec.legacy = false; rec.bytes = 0; await idb.put('areas', rec);
  await checkAll(); await dropOldStore();
}

function setStatus(t) { document.getElementById('st-status').textContent = t; }
const sleep = ms => new Promise(r => setTimeout(r, ms));

function stateText(a) {
  const st = areaState[a.id];
  if (!st || st.total === undefined) return ['…', 'none'];
  if (st.downloading) return [`Downloading ${st.present.toLocaleString()} / ${st.total.toLocaleString()}`, 'none'];
  if (st.unreadable) return ['STORED TILES DON\'T READ BACK on this phone: not usable offline. Tap Self-check, then Download / resume on wifi', 'bad'];
  if (st.present === st.total) return ['Fully stored ✓', 'ok'];
  if (st.legacy && st.v1bad) return ['Old format, and this phone can\'t read it back: NOT usable offline. On wifi tap Download / resume (downloads what won\'t read back, up to the full area)', 'bad'];
  if (st.legacy) return ['Stored the old way: still works offline. On wifi, tap Download / resume once to repack it (reuses what is stored)', 'warn'];
  if (st.present === 0 || !st.wanted) return ['Not downloaded', 'none'];
  return [`MISSING ${(st.total - st.present).toLocaleString()} of ${st.total.toLocaleString()} tiles`, 'bad'];
}

function updateAreaRow(a) {
  const el = document.querySelector(`.area[data-id="${a.id}"]`); if (!el) return;
  const st = areaState[a.id] || {};
  const [t, cls] = stateText(a);
  const s = el.querySelector('.state'); s.textContent = t; s.className = 'state ' + cls;
  const p = el.querySelector('progress'); p.max = st.total || 1; p.value = st.present || 0;
}

async function renderStorage() {
  const box = document.getElementById('st-areas');
  box.innerHTML = '';
  for (const a of MANIFEST.areas) {
    const rec = await storedRecord(a.id);
    const div = document.createElement('div'); div.className = 'area'; div.dataset.id = a.id;
    div.innerHTML = `
      <div class="top"><input type="checkbox" id="sel-${a.id}" ${rec.selected ? 'checked' : ''}><label for="sel-${a.id}">${a.name}</label></div>
      <div class="meta">${a.resorts.map(r => r.name).join(', ')}<br>
        ${a.count_total.toLocaleString()} tiles · about ${fmtMB(a.bytes_total_est)}${rec.bytes ? ` · downloaded ${fmtMB(rec.bytes)}` : ''}<br>
        <span class="state">…</span></div>
      <progress value="0" max="1"></progress>
      <div class="btns"><button data-act="go">Download / resume</button><button data-act="del">Delete</button><button data-act="zoom">Show</button></div>`;
    div.querySelector('input').onchange = async (e) => { const r = await storedRecord(a.id); r.selected = e.target.checked; await idb.put('areas', r);
      if (areaState[a.id]) areaState[a.id].wanted = !!(r.downloaded || r.selected); updateAreaRow(a); updateWarnings(); };
    div.querySelector('[data-act=go]').onclick = () => downloadAreas([a.id]);
    div.querySelector('[data-act=del]').onclick = () => deleteArea(a.id);
    div.querySelector('[data-act=zoom]').onclick = () => { hide('storage'); map.fitBounds([[a.bbox[0], a.bbox[1]], [a.bbox[2], a.bbox[3]]], { padding: 30 }); };
    box.appendChild(div);
    updateAreaRow(a);
  }
  // persistence + usage
  let persisted = false;
  try { persisted = await navigator.storage?.persisted?.(); } catch (e) {}
  document.getElementById('st-persist').innerHTML = persisted
    ? 'Persistent storage: <b>granted ✓</b>'
    : 'Persistent storage: <b>not granted</b>. The phone may clear stored maps if it runs short of space: keep a few GB free, and tap <em>Check all</em> before each day out.';
  try {
    const e = await navigator.storage.estimate();
    let want = 0; for (const a of MANIFEST.areas) { const st = areaState[a.id]; if (st && st.wanted && st.present === st.total) want += a.bytes_total_est || 0; }
    document.getElementById('st-usage').textContent = `Using ${fmtMB(e.usage || 0)}${e.quota ? ` of about ${fmtMB(e.quota)}` : ''}` +
      (want && e.usage < want * 0.5 ? `. The stored areas need about ${fmtMB(want)}, so some of them may not really be on this phone: tap Self-check.` : '');
  } catch (e) {}
}

async function updateWarnings() {
  // Warn on the main screen if any area the user downloaded or selected is incomplete.
  const bad = [], old = [];
  for (const a of MANIFEST.areas) {
    const rec = await storedRecord(a.id); const st = areaState[a.id];
    if (st && !st.downloading && (st.unreadable || (st.legacy && st.v1bad))) { bad.push(`${a.name}: stored tiles don't read back on this phone, so it is not usable offline`); continue; }
    if (st && st.legacy && !st.downloading && st.present < st.total) { old.push(a.name); continue; }
    if ((rec.downloaded || rec.selected) && st && st.total !== undefined && st.present < st.total && !st.downloading) bad.push(`${a.name}: ${(st.total - st.present).toLocaleString()} tiles missing`);
  }
  const w = document.getElementById('warnbar');
  w.hidden = !bad.length && !old.length;
  w.textContent = [bad.length ? '⚠ Offline map incomplete. ' + bad.join('; ') + '.' : '',
    old.length ? `Maps update: on wifi, open Offline and tap Download / resume on each area marked "Stored the old way" (${old.length}), once, so the app opens fast. It mostly reuses what is stored; the maps still work until then.` : ''].filter(Boolean).join(' ');
  placeLegend();
  document.getElementById('storage-badge').hidden = !bad.length && !old.length;
  checkCoverage();
}

/* ------------------------------------------------------------ OSM lifts & runs */
async function loadOsm() {
  const feats = [];
  const files = MANIFEST.areas.flatMap(a => (a.files || []).filter(f => f.startsWith('data/osm/')));
  // In parallel: on a weak signal each file can wait a few seconds for the network before storage answers.
  const parts = await Promise.all(files.map(f => fetch(BASE + f).then(r => r.ok ? r.json() : null).catch(() => null)));
  for (const p of parts) if (p) feats.push(...p.features);
  // Ski roads: OSM rarely tags them in Japan (piste:type=connection), but some easy runs are named as roads
  // (林道 forest road, 迂回路 detour, ロード / Road, Traverse, Connection). Draw those dashed too.
  for (const f of feats) if (f.properties.kind === 'run' && f.properties.difficulty === 'easy' && ROAD_NAME.test(f.properties.name || '')) f.properties.road = true;
  // A dot at each end station so lifts read at a glance
  for (const f of feats.slice()) if (f.properties.kind === 'lift' && f.geometry.type === 'LineString') {
    const c = f.geometry.coordinates;
    for (const pt of [c[0], c[c.length - 1]]) feats.push({ type: 'Feature', properties: { kind: 'lift_end' }, geometry: { type: 'Point', coordinates: pt } });
  }
  map.getSource('osm')?.setData({ type: 'FeatureCollection', features: feats });
  skiOutlines = feats.filter(f => f.properties.kind === 'ski_area' && f.geometry.type === 'Polygon' && OUTLINE_RESORT[f.properties.name]);
}
// OSM ski-area outline name -> resort id, used to name the resort the user is standing in. Kyukamura Myoko has no resort entry.
const OUTLINE_RESORT = { 'Hakuba Goryu': 'goryu', 'Hakuba 47': 'hakuba47', 'Hakuba Happo One': 'happo-one', 'Hakuba Iwatake': 'iwatake',
  'Hakuba Norikura Onsen Ski Resort': 'norikura', 'Hakuba Cortina': 'cortina', 'Tsugaike Kogen': 'tsugaike', 'ARAI SNOW RESORT': 'lotte-arai',
  'Tangram Madarao Ski Circus': 'tangram', 'Madarao Kogen Mountain Resort': 'madarao', 'Myoko Suginohara Ski Resort': 'suginohara',
  'Ikenotaira Onsen ALPEN BLICK Ski Resort': 'ikenotaira', 'Akakura Kanko Ski Resort': 'akakura-kanko', 'Akakura Onsen Ski Area': 'akakura-onsen',
  'Seki Onsen Ski Area': 'seki-onsen' };
let mapLoaded; const mapReady = new Promise(r => { mapLoaded = r; });   // settles at the map's first 'load'
let skiOutlines = [], osmLoaded; const osmReady = new Promise(r => { osmLoaded = r; });   // settles after the first lifts & runs load
// The one resort whose outline holds this point, or null (none, or on a shared boundary inside two).
function resortAt(lon, lat) {
  const ids = [...new Set(skiOutlines.filter(f => inRing([lon, lat], f.geometry.coordinates[0])).map(f => OUTLINE_RESORT[f.properties.name]))];
  return ids.length === 1 ? ids[0] : null;
}
// Top dropdown names the resort under the centre of the map, updated when a move ends (never per frame, and not during
// the opening flight). A resort just picked or flown to stays named until the user moves the map themselves, because a
// resort's stored centre can sit just outside its OSM outline (Iwatake, Goryu).
let menuHold = null;
function nameMapCentre() {
  if (flyIn) return;
  if (menuHold) { showLandedResort(menuHold); return; }
  if (!skiOutlines.length) return;           // outlines not loaded yet: leave the name as it is
  const c = map.getCenter(); showLandedResort(resortAt(c.lng, c.lat));
}
// The outlines may still be loading at launch: name the resort once they are in, without holding the map.
function nameWhereIAm() { const p = me; Promise.race([osmReady, new Promise(r => setTimeout(r, 20000))]).then(() => { if (p && !menuHold) showLandedResort(resortAt(p.lon, p.lat)); window.__named = true; }); }
function showLandedResort(id) { const sel = document.getElementById('resort'); sel.value = id && sel.querySelector(`option[value="${id}"]`) ? id : ''; }

/* ------------------------------------------------------------ Powder-guide notes */
async function loadGuide() {
  try { const r = await fetch(BASE + 'data/guide.json'); if (r.ok) map.getSource('guide')?.setData(await r.json()); } catch (e) {}
}
function esc(t) { return String(t).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c])); }
function showGuideNote(f, at) {
  const p = f.properties, zone = f.geometry.type !== 'Point', est = p.estimate === true || p.estimate === 'true';
  new maplibregl.Popup({ maxWidth: '280px' }).setLngLat(zone ? at : f.geometry.coordinates).setHTML(
    `<div class="gnote"><b>${esc(GUIDE_TAG[p.kind] || '')}: ${esc(p.name)}${est ? ' (estimate)' : ''}</b><p>${esc(p.note)}</p>` +
    `<p class="small">${zone ? 'Approximate outline (' : 'Approximate position (marks '}${esc(p.anchor)}). From your guide notes, not official. ` +
    `Not a safety rating. <a href="guide.html">Guide</a></p></div>`).addTo(map);
}

/* ------------------------------------------------------------ GPS */
let me = null, meMarker = null, follow = false, compassHeading = null, lastFixAt = 0;
/* Magnetic declination (GSI 2020.0 table, west positive). iOS compass is magnetic; true = magnetic - west declination. */
let declGrid = null;
fetch('data/declination.json').then(r => r.json()).then(j => { declGrid = j.grid; }).catch(() => {});
function declAt(lon, lat) {
  if (!declGrid) return 8.0;  // regional value if the table isn't loaded yet
  let best = null, bd = Infinity;
  for (const [la, lo, d] of declGrid) { const e = (la - lat) ** 2 + ((lo - lon) * 0.8) ** 2; if (e < bd) { bd = e; best = d; } }
  return best;
}
function circlePoly(lon, lat, r) {
  const pts = []; const R = 6378137;
  for (let i = 0; i <= 64; i++) {
    const t = i / 64 * 2 * Math.PI;
    const dLat = (r * Math.cos(t)) / R, dLon = (r * Math.sin(t)) / (R * Math.cos(lat * Math.PI / 180));
    pts.push([lon + dLon * 180 / Math.PI, lat + dLat * 180 / Math.PI]);
  }
  return { type: 'Feature', geometry: { type: 'Polygon', coordinates: [pts] }, properties: {} };
}
function makeMarker() {
  const el = document.createElement('div'); el.className = 'me';
  el.innerHTML = `<svg class="cone" viewBox="0 0 60 60"><defs><linearGradient id="cg" x1="0" y1="1" x2="0" y2="0"><stop offset="0" stop-color="#1a73e8" stop-opacity=".9"/><stop offset="1" stop-color="#1a73e8" stop-opacity="0"/></linearGradient></defs><path d="M30 51 L12 6 A40 40 0 0 1 48 6 Z" fill="url(#cg)"/></svg><div class="dot"></div>`;
  return new maplibregl.Marker({ element: el, rotationAlignment: 'map' });
}
let gpsAnswered; const gpsAnswer = new Promise(r => { gpsAnswered = r; });   // settles at the first fix or error
function onPos(p) {
  gpsAnswered();
  const c = p.coords; lastFixAt = Date.now();
  me = { lon: c.longitude, lat: c.latitude, acc: c.accuracy, alt: c.altitude, altAcc: c.altitudeAccuracy, heading: c.heading, speed: c.speed };
  if (!meMarker) meMarker = makeMarker().setLngLat([me.lon, me.lat]).addTo(map);
  meMarker.setLngLat([me.lon, me.lat]);
  meMarker.getElement().classList.remove('stale');
  map.getSource('acc')?.setData({ type: 'FeatureCollection', features: [circlePoly(me.lon, me.lat, c.accuracy)] });
  updateHeading();
  if (follow) map.easeTo({ center: [me.lon, me.lat], duration: 300 });
  renderReadout(); lookupDem(me.lon, me.lat); checkCoverage();
  recordFix(c, p.timestamp || Date.now());
}
/* Warn when the GPS point is outside every fully downloaded area (map may be blank offline). */
let areaPolys = null, covState = null, mapEle = null, gpsErr = null;
/* One compact line by default; tap the readout for coordinates, GPS altitude and compass detail. */
function renderLine() {
  const el = document.getElementById('ro-line'); if (!el) return;
  if (!me) { el.innerHTML = gpsErr ? `<span class="bad">${gpsErr}</span>` : 'GPS: waiting…'; return; }
  const age = Math.round((Date.now() - lastFixAt) / 1000);
  const acc = `<span class="${me.acc > 30 ? 'bad' : ''}">±${Math.round(me.acc)} m</span>`;
  const stale = age > 10 ? ` <span class="bad">${age}s old</span>` : '';
  if (covState === 'out') { el.innerHTML = `<span class="bad">Outside map areas</span> · ${acc}${stale}`; return; }
  const ele = mapEle != null ? `${Math.round(mapEle).toLocaleString()} m` : 'Elevation n/a';
  el.innerHTML = `${ele} · ${acc}${stale}${covState === 'partial' ? ' · <span class="bad">not downloaded</span>' : ''}`;
}
function inRing(pt, ring) {
  let ins = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i], [xj, yj] = ring[j];
    if ((yi > pt[1]) !== (yj > pt[1]) && pt[0] < (xj - xi) * (pt[1] - yi) / (yj - yi) + xi) ins = !ins;
  }
  return ins;
}
async function checkCoverage() {
  if (!me) return;
  if (!areaPolys) { try { areaPolys = (await (await fetch(BASE + 'data/resorts.geojson')).json()).features.filter(f => f.geometry.type === 'Polygon'); } catch (e) { return; } }
  const pt = [me.lon, me.lat];
  const inside = areaPolys.filter(f => inRing(pt, f.geometry.coordinates[0]));
  const stored = inside.some(f => { const st = areaState[f.properties.id]; return st && st.total && st.present === st.total; });
  const el = document.getElementById('ro-cov');
  covState = stored ? 'ok' : (inside.length ? 'partial' : 'out'); renderLine();
  el.hidden = stored;
  el.textContent = inside.length ? 'This area is not fully downloaded: the map may be blank offline here.' : 'You are outside the downloaded map areas: no contours or offline map here.';
}
function onPosErr(e) {
  gpsAnswered();
  gpsErr = e.code === 1 ? 'GPS off: allow Location in Settings' : 'GPS: no fix yet'; renderLine();
  document.getElementById('ro-pos').innerHTML = `<span class="bad">GPS: ${e.code === 1 ? 'permission denied. Allow Location for this app in Settings.' : e.message || 'no fix'}</span>`;
}
function updateHeading() {
  const h = currentHeading();
  // Heading up: turn the map with you, at most 10 times a second and only for changes over 2°.
  if (headingUp && h != null && Date.now() - lastHeadAt > 100) {
    const d = Math.abs(((h - map.getBearing()) % 360 + 540) % 360 - 180);
    if (d > 2) { lastHeadAt = Date.now(); map.rotateTo(h, { duration: 150 }); }
  }
  if (!meMarker) return;
  const cone = meMarker.getElement().querySelector('.cone');
  if (h == null) { cone.style.display = 'none'; return; }
  cone.style.display = 'block'; cone.style.transform = `rotate(${h}deg)`;
}
function renderReadout() {
  if (!me) return;
  gpsErr = null; renderLine();
  const age = Math.round((Date.now() - lastFixAt) / 1000);
  const accCls = me.acc > 30 ? 'bad' : '';
  document.getElementById('ro-pos').innerHTML = `${me.lat.toFixed(5)}, ${me.lon.toFixed(5)} <span class="${accCls}">±${Math.round(me.acc)} m</span>${age > 10 ? ` <span class="bad">(${age}s old)</span>` : ''}`;
  document.getElementById('ro-alt').textContent = me.alt != null ? `GPS altitude ${Math.round(me.alt).toLocaleString()} m${me.altAcc ? ` ±${Math.round(me.altAcc)}` : ''}` : 'GPS altitude: n/a';
}
setInterval(() => { if (me) { renderReadout(); if (Date.now() - lastFixAt > 30000 && meMarker) meMarker.getElement().classList.add('stale'); } }, 2000);

let gpsWatch = null, gpsTimer = null, gpsStarted = false;
const SAVER_MS = 20000;
function startGps() {
  if (!('geolocation' in navigator)) { onPosErr({ message: 'not supported' }); return; }
  gpsStarted = true;
  if (gpsWatch != null) { navigator.geolocation.clearWatch(gpsWatch); gpsWatch = null; }
  clearInterval(gpsTimer); gpsTimer = null;
  if (batterySaver) {
    // Battery saver: one fix every 20 s, so the GPS can rest in between (the map and compass keep working).
    const once = () => navigator.geolocation.getCurrentPosition(onPos, onPosErr, { enableHighAccuracy: true, maximumAge: 5000, timeout: 15000 });
    once(); gpsTimer = setInterval(once, SAVER_MS);
  } else {
    gpsWatch = navigator.geolocation.watchPosition(onPos, onPosErr, { enableHighAccuracy: true, maximumAge: 0, timeout: 60000 });
  }
}
let compassOn = false, headingUp = false, lastHeadAt = 0;
function showBearing() {
  document.getElementById('needle').style.transform = `rotate(${-map.getBearing()}deg)`;
}
function currentHeading() {
  // Course over ground when moving; otherwise the compass (if enabled).
  if (me && me.heading != null && !isNaN(me.heading) && (me.speed || 0) > 0.7) return me.heading;
  return compassHeading;
}
function setHeadingUp(on) {
  headingUp = on;
  document.getElementById('btn-compass').classList.toggle('on', on);
  if (on) {
    follow = true; document.getElementById('btn-centre').classList.add('on');
    const h = currentHeading();
    map.easeTo({ bearing: h != null ? h : map.getBearing(), center: me ? [me.lon, me.lat] : undefined, duration: 400 });
  } else map.easeTo({ bearing: 0, duration: 400 });
}
/* Compass button: rotated map -> north up; north up -> heading up (map turns as you turn); heading up -> north up. */
async function onCompassBtn() {
  if (headingUp) { setHeadingUp(false); return; }
  if (Math.abs(map.getBearing()) > 0.5) { map.easeTo({ bearing: 0, duration: 400 }); return; }
  await enableCompass();
  if (!compassOn) { alert('Heading up needs the compass. Allow Motion & Orientation access for this app, then try again.'); return; }
  setHeadingUp(true);
}
async function enableCompass() {
  if (compassOn) return;
  try {
    if (typeof DeviceOrientationEvent !== 'undefined' && DeviceOrientationEvent.requestPermission) {
      const r = await DeviceOrientationEvent.requestPermission(); if (r !== 'granted') return;
    }
    window.addEventListener('deviceorientation', (e) => {
      // iOS: webkitCompassHeading (degrees clockwise from north). Others: alpha only if absolute.
      const ref = me ? [me.lon, me.lat] : map.getCenter().toArray();
      const decl = declAt(ref[0], ref[1]);
      if (e.webkitCompassHeading != null) compassHeading = (e.webkitCompassHeading - decl + 360) % 360;
      else if (e.absolute && e.alpha != null) compassHeading = (360 - e.alpha - decl + 360) % 360;
      const acc = e.webkitCompassAccuracy;   // iOS: expected error in degrees; negative = not calibrated
      document.getElementById('ro-head').innerHTML = `Compass: true north (${decl.toFixed(1)}° W declination applied)` +
        (acc != null && (acc < 0 || acc > 20) ? ` <span class="bad">· inaccurate${acc > 0 ? ` (±${Math.round(acc)}°)` : ''}: move the phone in a figure 8, away from metal</span>` : (acc != null ? ` ±${Math.round(acc)}°` : ''));
      updateHeading();
    }, true);
    compassOn = true;
  } catch (e) {}
}

/* DEM elevation at the GPS position, from the cached GSI elevation tiles (works offline once downloaded). */
const demCache = new Map();
async function demTile(name, z, x, y) {
  const key = `${name}/${z}/${x}/${y}`;
  if (demCache.has(key)) return demCache.get(key);
  let data = null;
  try {
    const r = await fetch(`${GSI}/${name}/${z}/${x}/${y}.png`);
    if (r.ok && r.headers.get('x-empty') !== '1') {
      const bmp = await createImageBitmap(await r.blob());
      const cv = new OffscreenCanvas(256, 256); const cx = cv.getContext('2d'); cx.drawImage(bmp, 0, 0);
      data = cx.getImageData(0, 0, 256, 256).data;
    }
  } catch (e) {}
  if (demCache.size > 48) demCache.delete(demCache.keys().next().value);
  demCache.set(key, data); return data;
}
function demAt(data, px, py) {
  const i = (py * 256 + px) * 4; const v = data[i] * 65536 + data[i + 1] * 256 + data[i + 2];
  if (v === 8388608) return null; return (v < 8388608 ? v : v - 16777216) * 0.01;
}
/* Slope shading, computed on the phone from the stored GSI elevation tiles (no extra download).
   Always from DEM5A (5 m laser) at z15, gaps filled from DEM10B; DEM10B alone is contour-derived and
   shows false terraces. z13/z14 tiles average the z15 slopes (4 or 16 child tiles). */
function decodeDem(d) {
  const out = new Float32Array(65536);
  for (let i = 0; i < 65536; i++) { const v = d[i * 4] * 65536 + d[i * 4 + 1] * 256 + d[i * 4 + 2]; out[i] = v === 8388608 ? NaN : (v < 8388608 ? v : v - 16777216) * 0.01; }
  return out;
}
const gridCache = new Map();
async function demGrid15(x, y) {
  const key = x + '/' + y; if (gridCache.has(key)) return gridCache.get(key);
  const a = await demTile('dem5a_png', 15, x, y);
  let g = a ? decodeDem(a) : null;
  // fill any gaps in DEM5A (or a missing tile) from DEM10B
  const b = (!g || g.some(isNaN)) ? await demTile('dem_png', 14, x >> 1, y >> 1) : null;
  if (g || b) {
    if (!g) g = new Float32Array(65536).fill(NaN);
    if (b) { const p = decodeDem(b), ox = (x & 1) * 128, oy = (y & 1) * 128;
      for (let r = 0; r < 256; r++) for (let c = 0; c < 256; c++) { const i = r * 256 + c; if (isNaN(g[i])) g[i] = p[(oy + (r >> 1)) * 256 + ox + (c >> 1)]; } }
  }
  if (gridCache.size > 40) gridCache.delete(gridCache.keys().next().value);
  gridCache.set(key, g); return g;
}
/* Slope in degrees for one z15 tile. The DEM is read with a border from the 8 neighbouring tiles (no seams),
   lightly smoothed (Gaussian, sigma 1.5 px = about 6 m, the data's own resolution) so 5 m micro-relief
   doesn't break faces into speckle, then Horn's 3x3 method. */
const SM_SIG = 1.5, SM_R = 4, PAD = SM_R + 1, W = 256 + 2 * PAD;
const SM_K = (() => { const k = []; let t = 0; for (let i = -SM_R; i <= SM_R; i++) { const v = Math.exp(-i * i / (2 * SM_SIG * SM_SIG)); k.push(v); t += v; } return k.map(v => v / t); })();
async function slopeGrid15(x, y) {
  const centre = await demGrid15(x, y); if (!centre) return null;
  const nb = {};
  for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) nb[dx + ',' + dy] = (dx || dy) ? await demGrid15(x + dx, y + dy) : centre;
  const src = new Float32Array(W * W);
  for (let r = 0; r < W; r++) for (let c = 0; c < W; c++) {
    let rr = r - PAD, cc = c - PAD, tx = 0, ty = 0;
    if (rr < 0) { ty = -1; rr += 256; } else if (rr > 255) { ty = 1; rr -= 256; }
    if (cc < 0) { tx = -1; cc += 256; } else if (cc > 255) { tx = 1; cc -= 256; }
    const t = nb[tx + ',' + ty]; let v = t ? t[rr * 256 + cc] : NaN;
    if (isNaN(v)) v = centre[Math.min(255, Math.max(0, r - PAD)) * 256 + Math.min(255, Math.max(0, c - PAD))];
    src[r * W + c] = v;
  }
  // separable Gaussian (NaN-aware)
  const tmp = new Float32Array(W * W), sm = new Float32Array(W * W);
  for (const [from, to, horiz] of [[src, tmp, true], [tmp, sm, false]]) {
    for (let r = 0; r < W; r++) for (let c = 0; c < W; c++) {
      let s = 0, w = 0;
      for (let k = -SM_R; k <= SM_R; k++) {
        const rr = horiz ? r : r + k, cc = horiz ? c + k : c; if (rr < 0 || rr >= W || cc < 0 || cc >= W) continue;
        const v = from[rr * W + cc]; if (isNaN(v)) continue; s += v * SM_K[k + SM_R]; w += SM_K[k + SM_R];
      }
      to[r * W + c] = w ? s / w : NaN;
    }
  }
  const n = 2 ** 15, lat = Math.atan(Math.sinh(Math.PI * (1 - 2 * (y + 0.5) / n)));
  const res = 40075016.686 * Math.cos(lat) / (256 * n);     // metres per pixel at z15
  const out = new Float32Array(65536);
  for (let r = 0; r < 256; r++) for (let c = 0; c < 256; c++) {
    const at = (dr, dc) => sm[(r + PAD + dr) * W + c + PAD + dc];
    const a = at(-1, -1), b = at(-1, 0), cc = at(-1, 1), d = at(0, -1), f = at(0, 1), gg = at(1, -1), h = at(1, 0), i = at(1, 1);
    const dzdx = ((cc + 2 * f + i) - (a + 2 * d + gg)) / (8 * res), dzdy = ((gg + 2 * h + i) - (a + 2 * b + cc)) / (8 * res);
    out[r * 256 + c] = Math.atan(Math.hypot(dzdx, dzdy)) * 180 / Math.PI;
  }
  return out;
}
const EMPTY_PNG = (async () => { const cv = new OffscreenCanvas(1, 1); cv.getContext('2d'); return await (await cv.convertToBlob({ type: 'image/png' })).arrayBuffer(); })();
async function slopeTile(z, x, y) {
  if (z < 13 || z > 15) return EMPTY_PNG;
  const k = 2 ** (15 - z), cell = 256 / k;
  const sum = new Float32Array(65536), cnt = new Uint16Array(65536); let any = false;
  for (let dy = 0; dy < k; dy++) for (let dx = 0; dx < k; dx++) {
    const sl = await slopeGrid15(x * k + dx, y * k + dy); if (!sl) continue; any = true;
    for (let r = 0; r < 256; r++) for (let c = 0; c < 256; c++) {
      const v = sl[r * 256 + c]; if (isNaN(v)) continue;
      const o = (dy * cell + Math.floor(r / k)) * 256 + dx * cell + Math.floor(c / k); sum[o] += v; cnt[o]++;
    }
  }
  if (!any) return EMPTY_PNG;
  const img = new ImageData(256, 256); const px = img.data;
  for (let i = 0; i < 65536; i++) {
    if (!cnt[i]) continue; const deg = sum[i] / cnt[i]; if (!(deg >= 30)) continue;
    const band = SLOPE_BANDS.find(([t]) => deg >= t)[1];
    px[i * 4] = band[0]; px[i * 4 + 1] = band[1]; px[i * 4 + 2] = band[2]; px[i * 4 + 3] = band[3];
  }
  const cv = new OffscreenCanvas(256, 256); cv.getContext('2d').putImageData(img, 0, 0);
  return await (await cv.convertToBlob({ type: 'image/png' })).arrayBuffer();
}
maplibregl.addProtocol('slope', async (params) => {
  const m = params.url.match(/^slope:\/\/(\d+)\/(\d+)\/(\d+)/);
  return { data: await slopeTile(+m[1], +m[2], +m[3]) };
});

// Aerial photo tiles from GSI (served from storage by the service worker when offline). In the touring ring only z17
// is stored, so a z18 tile that can't be had is drawn from its stored z17 parent, enlarged, instead of a blank square.
const photoUrl = (z, x, y) => `${GSI}/seamlessphoto/${z}/${x}/${y}.jpg`;
maplibregl.addProtocol('gsiphoto', async (params, ac) => {
  const [z, x, y] = params.url.match(/^gsiphoto:\/\/(\d+)\/(\d+)\/(\d+)/).slice(1).map(Number);
  const r = await fetch(photoUrl(z, x, y), { signal: ac.signal }).catch(e => { if (ac.signal.aborted) throw e; return null; });
  if (r && r.ok) return { data: await r.arrayBuffer() };
  if (z !== 18) throw new Error(`photo tile ${z}/${x}/${y}: ${r ? r.status : 'no network'}`);
  const p = await fetch(photoUrl(17, x >> 1, y >> 1), { signal: ac.signal });
  if (!p.ok) throw new Error(`photo tile 17/${x >> 1}/${y >> 1}: ${p.status}`);
  const bmp = await createImageBitmap(await p.blob());
  const cv = document.createElement('canvas'); cv.width = cv.height = 256;
  const g = cv.getContext('2d'); g.imageSmoothingQuality = 'high';
  g.drawImage(bmp, (x & 1) * 128, (y & 1) * 128, 128, 128, 0, 0, 256, 256); bmp.close?.();
  const out = await new Promise(res => cv.toBlob(res, 'image/jpeg', 0.9));
  return { data: await out.arrayBuffer() };
});

async function lookupDem(lon, lat) {
  for (const [name, z, label] of [['dem5a_png', 15, 'DEM5A 5 m'], ['dem_png', 14, 'DEM10B 10 m']]) {
    const n = 2 ** z; const fx = (lon + 180) / 360 * n; const fy = (1 - Math.asinh(Math.tan(lat * Math.PI / 180)) / Math.PI) / 2 * n;
    const x = Math.floor(fx), y = Math.floor(fy);
    const d = await demTile(name, z, x, y); if (!d) continue;
    const h = demAt(d, Math.min(255, Math.floor((fx - x) * 256)), Math.min(255, Math.floor((fy - y) * 256)));
    if (h == null) continue;
    mapEle = h; renderLine();
    document.getElementById('ro-map').textContent = `Map elevation ${Math.round(h).toLocaleString()} m (${label}, at GPS point)`;
    return;
  }
  mapEle = null; renderLine();
  document.getElementById('ro-map').textContent = 'Map elevation: not stored here';
}

/* ------------------------------------------------------------ lines: GPX import + drawing */
let lines = [];
async function loadLines() { lines = await idb.all('lines'); refreshLines(); }
function refreshLines() {
  map.getSource('lines')?.setData({ type: 'FeatureCollection', features: lines.filter(l => !l.hidden).map(l => ({ type: 'Feature', properties: { name: l.name, color: l.color }, geometry: { type: 'LineString', coordinates: l.coords } })) });
  const box = document.getElementById('ln-list'); box.innerHTML = lines.length ? '' : '<p class="hint">No lines yet.</p>';
  for (const l of lines) {
    const d = document.createElement('div'); d.className = 'line-item';
    d.innerHTML = `<span class="nm"></span><button data-a="show">${l.hidden ? 'Show' : 'Hide'}</button><button data-a="zoom">Zoom</button><button data-a="del">Delete</button>`;
    d.querySelector('.nm').textContent = `${l.name} (${(lengthM(l.coords) / 1000).toFixed(2)} km)`;
    d.querySelector('[data-a=show]').onclick = async () => { l.hidden = !l.hidden; await idb.put('lines', l); refreshLines(); };
    d.querySelector('[data-a=zoom]').onclick = () => { hide('lines'); fitCoords(l.coords); };
    d.querySelector('[data-a=del]').onclick = async () => { if (confirm(`Delete ${l.name}?`)) { await idb.del('lines', l.id); lines = lines.filter(x => x !== l); refreshLines(); } };
    box.appendChild(d);
  }
}
function lengthM(cs) {
  let s = 0; for (let i = 1; i < cs.length; i++) { const [a, b] = [cs[i - 1], cs[i]]; const k = Math.PI / 180;
    const dLat = (b[1] - a[1]) * k, dLon = (b[0] - a[0]) * k; const h = Math.sin(dLat / 2) ** 2 + Math.cos(a[1] * k) * Math.cos(b[1] * k) * Math.sin(dLon / 2) ** 2;
    s += 2 * 6371000 * Math.asin(Math.sqrt(h)); } return s;
}
function fitCoords(cs) {
  const b = cs.reduce((b, c) => [Math.min(b[0], c[0]), Math.min(b[1], c[1]), Math.max(b[2], c[0]), Math.max(b[3], c[1])], [180, 90, -180, -90]);
  map.fitBounds([[b[0], b[1]], [b[2], b[3]]], { padding: 60, maxZoom: 17 });
}
function parseGpx(text, fname) {
  const doc = new DOMParser().parseFromString(text, 'application/xml');
  if (doc.querySelector('parsererror')) throw new Error('not valid GPX/XML');
  const out = [];
  const num = (v) => (v == null || v.trim() === '') ? NaN : +v;
  const take = (els, nm) => { const cs = [...els].map(p => [num(p.getAttribute('lon')), num(p.getAttribute('lat'))]).filter(c => isFinite(c[0]) && isFinite(c[1]) && Math.abs(c[1]) <= 90 && Math.abs(c[0]) <= 180); if (cs.length > 1) out.push({ name: nm, coords: cs }); };
  doc.querySelectorAll('trk').forEach((t, i) => t.querySelectorAll('trkseg').forEach((s, j) => take(s.querySelectorAll('trkpt'), (t.querySelector('name')?.textContent || fname) + (j ? ` (${j + 1})` : ''))));
  doc.querySelectorAll('rte').forEach(r => take(r.querySelectorAll('rtept'), r.querySelector('name')?.textContent || fname));
  if (!out.length) { const w = doc.querySelectorAll('wpt'); if (w.length > 1) take(w, fname + ' (waypoints)'); }
  return out;
}
async function importFiles(files) {
  let n = 0;
  for (const f of files) {
    try {
      const got = parseGpx(await f.text(), f.name.replace(/\.gpx$/i, ''));
      if (!got.length) { alert(`${f.name}: no track, route or waypoints found.`); continue; }
      for (const l of got) {
        const rec = { id: 'l' + Date.now() + Math.random().toString(36).slice(2, 7), name: l.name, coords: l.coords, color: '#e6007e', created: Date.now() };
        await idb.put('lines', rec); lines.push(rec); n++;
      }
    } catch (e) { alert(`${f.name}: ${e.message}`); }
  }
  refreshLines(); if (n) { hide('lines'); fitCoords(lines[lines.length - 1].coords); }
}
let draft = null;
function setDraft() {
  const f = []; if (draft && draft.length) { f.push(...draft.map(c => ({ type: 'Feature', geometry: { type: 'Point', coordinates: c }, properties: {} })));
    if (draft.length > 1) f.push({ type: 'Feature', geometry: { type: 'LineString', coordinates: draft }, properties: {} }); }
  map.getSource('draft').setData({ type: 'FeatureCollection', features: f });
  document.getElementById('draw-info').textContent = draft && draft.length ? `${draft.length} points · ${(lengthM(draft) / 1000).toFixed(2)} km` : 'Tap the map to add points';
}
function startDraw() { draft = []; hide('lines'); document.getElementById('drawbar').hidden = false; setDraft(); }
function endDraw() { draft = null; document.getElementById('drawbar').hidden = true; setDraft(); }

/* ------------------------------------------------------------ keep screen on */
let awake = false, wakeSentinel = null;
async function setAwake(on) {
  awake = on;
  if (on) {
    try { wakeSentinel = await navigator.wakeLock.request('screen'); }
    catch (e) {
      awake = false;
      // Say it once per session: REC tries this on every start, and a repeat pop-up with gloves on is a nuisance.
      if (!sessionStorage.getItem('wakeWarned')) { sessionStorage.setItem('wakeWarned', '1'); alert('This iPhone did not allow "keep screen on" for the app. Instead set Settings > Display & Brightness > Auto-Lock to Never while touring (and back afterwards).'); }
    }
  } else { try { await wakeSentinel?.release(); } catch (e) {} wakeSentinel = null; }
  document.getElementById('btn-awake').classList.toggle('on', awake);
  document.getElementById('ro-awake').hidden = !awake;
}
document.addEventListener('visibilitychange', () => { if (awake && document.visibilityState === 'visible') navigator.wakeLock?.request('screen').then(s => { wakeSentinel = s; }).catch(() => {}); });


/* ------------------------------------------------------------ track while open */
// iPhone stops giving web apps a position when the screen locks or the app is in the background,
// so the track has gaps then. A gap over 90 s starts a new segment, so no straight line is drawn across it.
let tracking = LS.getItem('tracking') === '1', trackPts = [], lastTrackSave = 0;
const GAP_MS = 90000;
function distM(a, b) { const k = Math.PI / 180, x = (b[0] - a[0]) * k * Math.cos((a[1] + b[1]) / 2 * k), y = (b[1] - a[1]) * k; return Math.sqrt(x * x + y * y) * 6371000; }
async function loadTrack() { try { trackPts = await idb.all('trackpts'); } catch (e) { trackPts = []; } drawTrack(); }
function trackSegments() {
  const segs = []; let cur = null, prev = null;
  for (const p of trackPts) { if (!prev || p.t - prev.t > GAP_MS) { cur = []; segs.push(cur); } cur.push(p); prev = p; }
  return segs;
}
function trackStats() {
  const segs = trackSegments(); let d = 0;
  for (const sg of segs) for (let i = 1; i < sg.length; i++) d += distM([sg[i - 1].lon, sg[i - 1].lat], [sg[i].lon, sg[i].lat]);
  return { n: trackPts.length, km: d / 1000, gaps: Math.max(0, segs.length - 1), since: trackPts[0] ? new Date(trackPts[0].t) : null };
}
function drawTrack() {
  map.getSource('track')?.setData({ type: 'FeatureCollection', features: trackSegments().filter(sg => sg.length > 1).map(sg => ({ type: 'Feature', properties: {}, geometry: { type: 'LineString', coordinates: sg.map(p => [p.lon, p.lat]) } })) });
  renderTrackPanel();
}
async function recordFix(c, t) {
  if (!tracking || c.accuracy > 50) return;   // skip poor fixes (e.g. first fix after unlocking)
  const last = trackPts[trackPts.length - 1];
  const pt = { t, lon: +c.longitude.toFixed(6), lat: +c.latitude.toFixed(6), ele: c.altitude != null ? Math.round(c.altitude) : (mapEle != null ? Math.round(mapEle) : null), acc: Math.round(c.accuracy) };
  if (last && t - last.t < 30000 && distM([last.lon, last.lat], [pt.lon, pt.lat]) < 5) return;
  trackPts.push(pt);
  try { await idb.add('trackpts', pt); } catch (e) {}   // saved point by point, so closing the app loses nothing
  if (Date.now() - lastTrackSave > 3000) { lastTrackSave = Date.now(); drawTrack(); }
}
function setTracking(on) {
  tracking = on; LS.setItem('tracking', on ? '1' : '0');
  document.getElementById('tr-toggle').classList.toggle('on', on);
  renderRec();
  if (on && !gpsStarted) startGps();
  renderLine(); renderTrackPanel();
}
// The REC spot at the end of the readout line: always there, so recording is one tap. Dim when off, red when on.
function renderRec() {
  const r = document.getElementById('btn-rec'); if (!r) return;
  r.classList.toggle('on', tracking); r.setAttribute('aria-pressed', String(tracking));
  r.title = tracking ? 'Recording your track: tap to stop' : 'Record my track';
  const bar = document.getElementById('recbar'); if (bar) bar.hidden = !tracking;
}
// A tap from the user (REC spot or the Lines switch). Starting also keeps the screen on, since a locked screen stops GPS
// and leaves gaps; stopping turns it off again only if it was switched on this way.
let awakeForTrack = false;
/* Launch, after OK on the safety screen (or straight away if it was seen today). Location is asked for first, and the
   fly-in waits for the answer, so iOS's location prompt comes before the animation, not on top of it. */
async function waitForLocationAnswer() {
  let perm = null;
  try { perm = await navigator.permissions.query({ name: 'geolocation' }); } catch (e) {}
  if (perm && perm.state !== 'prompt') return;            // already allowed or refused: no prompt will show
  const waits = [gpsAnswer, sleep(perm ? 20000 : 5000)];  // a fix or an error also means it was answered
  if (perm) waits.push(new Promise(r => perm.addEventListener('change', r, { once: true })));
  await Promise.race(waits);
}
// Things iOS only allows from a tap: the compass and a resumed track's Awake.
function tapOnlyStarts() {
  enableCompass();
  // A track still recording from last time: keep the screen on again, as starting REC does (iOS drops the wake lock on close).
  // Marked first, so a tap that is itself REC stopping the track turns Awake off again.
  if (tracking && !awake) { awakeForTrack = true; setAwake(true).then(() => { if (!awake) awakeForTrack = false; }); }
}
async function launch(fromTap) {
  hide('intro'); LS.setItem('skiareaSeen', '1'); LS.setItem('introDay', todayKey());
  if (fromTap) tapOnlyStarts();
  else document.addEventListener('pointerdown', tapOnlyStarts, { once: true, capture: true });   // the first touch does it
  if (!gpsStarted) startGps();
  await waitForLocationAnswer();
  await mapReady;                         // a same-day reopen launches at once: don't fly over a map still loading
  startFlyIn();
}
/* Start resort: the app opens over Japan and flies in to it after the first screen. Happo One until changed. */
const HOME_KEY = 'homeResort';
function homeResort() { const id = LS.getItem(HOME_KEY) || 'happo-one'; return allResorts().find(r => r.id === id) || allResorts().find(r => r.id === 'happo-one'); }
const JAPAN_VIEW = { center: [137.6, 37.4], zoom: 5 };
let flyIn = null;   // { target } while the opening flight runs
async function startFlyIn() {
  const r = homeResort(); if (!r) return;
  const target = { center: [r.center[1], r.center[0]], zoom: 14 };
  // On the mountain: if GPS already has a fix inside a map area, open on the user (as Me) instead of flying.
  // Never waits for GPS: with no fix yet (or outside every area) the flight plays.
  if (await onMountain()) { window.__launch = 'me'; map.jumpTo({ center: [me.lon, me.lat], zoom: 15 }); centreOnMe(); nameWhereIAm(); return; }
  window.__launch = 'fly';
  if (matchMedia('(prefers-reduced-motion: reduce)').matches) { map.jumpTo(target); menuHold = r.id; showLandedResort(r.id); return; }
  flyIn = { target, id: r.id }; window.__flying = true;
  await prefetchOverview(1500);          // online: get the low-zoom tiles first so the flight isn't grey
  if (!flyIn) return;                    // skipped while waiting
  if (await onMountain()) { endFlyIn(); window.__launch = 'me'; map.jumpTo({ center: [me.lon, me.lat], zoom: 15 }); centreOnMe(); nameWhereIAm(); return; }   // a fix came in before take-off
  map.flyTo({ ...target, duration: 4500, curve: 1.3, essential: true });
  map.once('moveend', () => { if (flyIn) { menuHold = flyIn.id; showLandedResort(flyIn.id); } endFlyIn(); });
}
async function onMountain() {
  if (!me) return false;
  if (covState == null) await checkCoverage();   // local polygons only, no network wait
  return covState === 'ok' || covState === 'partial';
}
function endFlyIn() { flyIn = null; window.__flying = false; }
function skipFlyIn() {
  // Any touch on the map, or a button that moves the map, ends the flight: jump straight to the resort.
  if (!flyIn) return false; const t = flyIn.target, id = flyIn.id; endFlyIn(); map.stop(); map.jumpTo(t); menuHold = id; showLandedResort(id); return true;
}
function centreOnMe() {
  const skipped = skipFlyIn(); menuHold = null;   // Me goes to the user, so the menu follows the map (centred on them)
  if (skipped && me) nameWhereIAm();
  follow = true; document.getElementById('btn-centre').classList.add('on');
  if (me) map.flyTo({ center: [me.lon, me.lat], zoom: Math.max(map.getZoom(), 15) });
}
async function userSetTracking(on) {
  setTracking(on);
  // Starting a track is a "where am I now" moment: centre and follow, as Me does, but only with a GPS fix inside a
  // map area ('ok' stored or 'partial' not downloaded), so tapping REC at home doesn't throw the map away. Stopping never moves it.
  if (on && me && (covState === 'ok' || covState === 'partial')) centreOnMe();
  if (on && !awake) { await setAwake(true); awakeForTrack = awake; }
  else if (!on && awakeForTrack) { awakeForTrack = false; if (awake) setAwake(false); }
}
function renderTrackPanel() {
  const el = document.getElementById('tr-stats'); if (!el) return;
  const st = trackStats();
  el.textContent = st.n ? `${st.n.toLocaleString()} points · ${st.km.toFixed(2)} km · since ${st.since.toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })}${st.gaps ? ` · ${st.gaps} gap${st.gaps > 1 ? 's' : ''} (screen locked or app closed)` : ''}` : (tracking ? 'Recording: waiting for a good GPS fix…' : 'No track recorded.');
  document.getElementById('tr-export').disabled = !st.n; document.getElementById('tr-clear').disabled = !st.n;
}
function trackGpx() {
  const esc = (v) => String(v).replace(/[<&]/g, c => c === '<' ? '&lt;' : '&amp;');
  const segs = trackSegments().map(sg => '    <trkseg>\n' + sg.map(p => `      <trkpt lat="${p.lat}" lon="${p.lon}">${p.ele != null ? `<ele>${p.ele}</ele>` : ''}<time>${new Date(p.t).toISOString()}</time></trkpt>`).join('\n') + '\n    </trkseg>').join('\n');
  return `<?xml version="1.0" encoding="UTF-8"?>\n<gpx version="1.1" creator="Japan Ski Maps" xmlns="http://www.topografix.com/GPX/1/1">\n  <trk><name>${esc('Track ' + new Date(trackPts[0].t).toLocaleDateString())}</name>\n${segs}\n  </trk>\n</gpx>\n`;
}
async function exportTrack() {
  if (!trackPts.length) return;
  const d = new Date(trackPts[0].t), name = `track-${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}.gpx`;
  const file = new File([trackGpx()], name, { type: 'application/gpx+xml' });
  try { if (navigator.canShare && navigator.canShare({ files: [file] })) { await navigator.share({ files: [file], title: name }); return; } } catch (e) { if (e.name === 'AbortError') return; }
  const a = document.createElement('a'); a.href = URL.createObjectURL(file); a.download = name; document.body.appendChild(a); a.click(); setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
}
async function clearTrack() {
  if (!confirm('Delete the recorded track from this phone? Export it first if you want to keep it.')) return;
  await idb.clear('trackpts'); trackPts = []; drawTrack();
}

/* ------------------------------------------------------------ emergency */
// Patrol numbers only where the resort's own trail map prints one (files in the user's "Japan 2027 / 05 Ski maps" folder).
// Emergency lines per resort, checked 16 Dec 2026 against the sources named. Patrol where a resort publishes one,
// otherwise the resort's own emergency line or office. Office lines may not answer outside lift hours.
const HV = 'Hakuba Valley Safety Tips 2024';
const RESCUE = {
  'happo-one':     { lines: [['0261-72-3704', 'Ski patrol']], src: 'Hakuba Valley trail map 2025-26' },
  'hakuba47':      { lines: [['0261-75-3533', 'Resort emergency line']], src: `Goryu safety page; ${HV}` },
  'goryu':         { lines: [['0261-75-2101', 'Resort emergency line (Alps-daira, Toomi)'], ['0261-75-2636', 'Resort emergency line (Iimori)']], src: `Goryu safety page; ${HV}` },
  'iwatake':       { lines: [['0261-72-2080', 'Resort emergency line']], src: HV },
  'tsugaike':      { lines: [['0261-83-2427', 'Resort emergency line']], src: HV },
  'norikura':      { lines: [['0261-82-3923', 'Resort emergency line']], src: HV },
  'cortina':       { lines: [['0261-82-2650', 'Resort emergency line']], src: HV },
  'lotte-arai':    { lines: [['0255-75-1165', 'Patrol team'], ['0255-75-1170', 'Resort office']], src: 'Lotte Arai safety rules page (undated)' },
  'suginohara':    { lines: [['0255-86-6211', 'Resort office, not patrol']], src: 'Prince Hotels resort site' },
  'akakura-kanko': { lines: [['0255-87-2503', 'Resort office']], src: 'Resort site 2026-27' },
  'ikenotaira':    { lines: [['0255-86-2370', 'Ski area office']], src: 'Resort site 2026-27' },
  'seki-onsen':    { lines: [['0255-82-2316', 'Resort office']], src: 'Resort site 2026-27' },
  'madarao':       { lines: [['0269-64-3214', 'Information centre']], src: 'Madarao, March 2026' },
  'tangram':       { lines: [['026-258-3511', 'Hotel and operator office']], src: 'Tokyu release, Dec 2023' },
  'akakura-onsen': { lines: [['0255-87-2125', 'Resort office']], src: 'Niigata tourism listing', unconfirmed: 'not confirmed: the resort site was offline' },
};
// Dial with the country code so it works on a roaming Australian SIM; show the domestic form.
const telIntl = (t) => '+81' + t.replace(/-/g, '').replace(/^0/, '');
function allResorts() { return MANIFEST.areas.flatMap(a => a.resorts); }
function nearestResort() {
  const ref = me ? [me.lat, me.lon] : [map.getCenter().lat, map.getCenter().lng];
  let best = null, bd = Infinity;
  for (const r of allResorts()) { const d = distM([ref[1], ref[0]], [r.center[1], r.center[0]]); if (d < bd) { bd = d; best = r; } }
  return best ? { r: best, km: bd / 1000 } : null;
}
function patrolHtml(r) {
  const x = RESCUE[r.id];
  if (!x) return `<span class="small bad">No number on file. Call 119, or tell any lift staff.</span>`;
  return x.lines.map(([t, label]) => `<a class="btnlink tel" href="tel:${telIntl(t)}">📞 ${t}</a> <span class="small">${label}</span>`).join('<br>')
    + `<br><span class="small">Source: ${x.src}${x.unconfirmed ? ` (<span class="bad">${x.unconfirmed}</span>)` : ''}.</span>`;
}
// The resort the user is in (by its outline), else the start resort.
function sosResort() {
  const id = me ? resortAt(me.lon, me.lat) : null;
  const r = id && allResorts().find(x => x.id === id);
  return r ? { r, why: "You're in" } : { r: homeResort(), why: 'Start resort' };
}

/* ------------------------------------------------------------ share position */
function dms(v, pos, neg) {
  const h = v >= 0 ? pos : neg; v = Math.abs(v); const d = Math.floor(v), m = Math.floor((v - d) * 60), sec = ((v - d) * 60 - m) * 60;
  return `${d}°${String(m).padStart(2, '0')}′${sec.toFixed(1).padStart(4, '0')}″${h}`;
}
function openShare() {
  const box = document.getElementById('sh-body'), sms = document.getElementById('sh-sms');
  const sr = sosResort();
  document.getElementById('sh-patrol').innerHTML = sr.r ? `<b>${sr.why}: ${sr.r.name}</b><br>${patrolHtml(sr.r)}` : '';
  document.getElementById('sh-all').innerHTML = allResorts().map(r => { const x = RESCUE[r.id];
    return `<li>${r.name}: ${x ? x.lines.map(([t, label]) => `<a href="tel:${telIntl(t)}">${t}</a> (${label})`).join(', ') + ` <i>${x.src}${x.unconfirmed ? ', ' + x.unconfirmed : ''}</i>` : '<span class="bad">missing</span>'}</li>`; }).join('');
  if (!me) { box.innerHTML = '<p class="big">No GPS fix yet.</p><p class="hint">Tap <b>Me</b> and wait for the blue dot, ideally with a clear view of the sky. You can still call below.</p>'; sms.hidden = true; document.getElementById('sh-copy').hidden = true; show('share'); return; }
  const age = Math.round((Date.now() - lastFixAt) / 1000);
  const dec = `${me.lat.toFixed(5)}, ${me.lon.toFixed(5)}`;
  const ele = document.getElementById('ro-map').textContent.replace(/ \(.*$/, '');
  box.innerHTML = `<p class="big">${dec}</p><p class="mid">${dms(me.lat, 'N', 'S')} ${dms(me.lon, 'E', 'W')}</p>
    <p class="hint">±${Math.round(me.acc)} m · fix ${age}s old · ${ele || ''}</p>`;
  const link = `https://maps.google.com/?q=${me.lat.toFixed(5)},${me.lon.toFixed(5)}`;
  const msg = `My position: ${dec} (±${Math.round(me.acc)} m, ${new Date(lastFixAt).toLocaleTimeString()}). ${dms(me.lat, 'N', 'S')} ${dms(me.lon, 'E', 'W')}. ${ele}. Map: ${link}`;
  sms.href = 'sms:&body=' + encodeURIComponent(msg); sms.hidden = false;
  const cp = document.getElementById('sh-copy'); cp.hidden = false; cp.textContent = 'Copy my position';
  cp.onclick = async () => { try { await navigator.clipboard.writeText(msg); cp.textContent = 'Copied ✓'; } catch (e) { prompt('Copy this:', msg); } };
  show('share');
}

/* ------------------------------------------------------------ guide panel (keeps the map and GPS running) */
function openGuide() {
  const f = document.getElementById('guideframe'); if (!f.src) f.src = 'guide.html';
  document.querySelectorAll('.maplibregl-popup').forEach(p => p.remove());
  show('guidebox');
}
document.addEventListener('click', (e) => { const a = e.target.closest('a[href="guide.html"]'); if (a) { e.preventDefault(); hide('sources'); openGuide(); } });


/* ------------------------------------------------------------ self-check (a one-tap airplane-mode test) */
const LAYER_NAMES = { seamlessphoto: 'photo', hillshademap: 'hillshade', relief: 'relief', contours: 'contours', dem5a_png: 'DEM 5 m', dem_png: 'DEM 10 m' };
async function selfCheck() {
  const out = document.getElementById('sc-out'); out.hidden = false; out.innerHTML = '<p class="small">Checking every stored file…</p>';
  const files = await caches.open(FILE_CACHE);
  const rows = [];
  // App itself: the page, code and map engine must be stored to open with no signal.
  const shell = (await caches.keys()).filter(k => k.startsWith('shell-'));
  let shellOk = false; if (shell.length) { const c = await caches.open(shell[shell.length - 1]); shellOk = !!(await c.match('index.html')) && !!(await c.match('vendor/maplibre-gl.js')); }
  rows.push(`<li class="${shellOk ? 'ok' : 'bad'}">App: ${shellOk ? 'stored ✓' : 'NOT stored: open the app once on wifi'}</li>`);
  let persisted = false; try { persisted = await navigator.storage?.persisted?.(); } catch (e) {}
  rows.push(`<li class="${persisted ? 'ok' : 'warn'}">Persistent storage: ${persisted ? 'granted ✓' : 'not granted (the phone may clear maps if it runs short of space)'}</li>`);
  let any = false;
  for (const a of MANIFEST.areas) {
    const rec = await storedRecord(a.id); if (!rec.downloaded && !rec.selected) continue; any = true;
    knownStored.clear();
    const chk = await checkArea(a, (d, t) => { out.innerHTML = `<p class="small">Checking every stored file: ${a.name}, ${Math.round(100 * d / t)}%</p>`; });
    // Every stored block: are all its tiles there, and do three of them read back? A block that fails is marked not
    // stored (its tiles are kept), so Download / resume fills it in.
    // Every tile is read and checked whole; damaged tiles are deleted, so Download / resume re-fetches only those.
    let broken = 0, damaged = 0; const dmg = {}; const stored = areaBlocks(a).blocks.filter(B => doneKeys.has(B.id));
    for (const [k, B] of stored.entries()) {
      if (!(k & 7)) out.innerHTML = `<p class="small">Reading every stored tile back: ${a.name}, ${Math.round(100 * k / stored.length)}%</p>`;
      try {
        const keys = B.tiles.map(t => t[2]), vals = await tdb.getTiles(keys);
        const bad = keys.filter((key, i) => !tileWhole(keyLayer(key), vals[i]));
        if (bad.length) {
          const there = bad.filter(key => vals[keys.indexOf(key)] !== undefined);
          damaged += there.length; for (const key of there) dmg[keyLayer(key)] = (dmg[keyLayer(key)] || 0) + 1;
          if (there.length) await tdb.delTiles(there);
          throw new Error('incomplete');
        }
      } catch (e) { broken++; await tdb.delDone(B.id).catch(() => {}); doneKeys.delete(B.id); }
    }
    if (damaged) tellSW();
    // Old-format bundles (build 20261217022529) still on the phone: do they read back here?
    const v1 = [...v1Keys].filter(id => id.startsWith(a.id + '|')); let v1bad = 0;
    for (const id of v1) {
      try { const r = await tdb.v1Get(id); const ends = []; for (let i = 0; i < r.idx.length; i += 2) if (r.idx[i + 1] > 0) ends.push([r.idx[i], r.idx[i + 1]]);
        for (const [off, len] of [ends[0], ends[ends.length >> 1], ends[ends.length - 1]].filter(Boolean)) if ((await r.blob.slice(off, off + len).arrayBuffer()).byteLength !== len) throw new Error('short'); }
      catch (e) { v1bad++; }
    }
    if (broken) { const c2 = await checkArea(a); chk.missing = c2.missing; chk.missBlocks = c2.missBlocks; }
    Object.assign(areaState[a.id] ||= {}, { unreadable: false, v1bad: v1bad > 0 });   // what failed is now counted as missing
    const by = {};
    for (const B of chk.missBlocks) by[B.layer] = (by[B.layer] || 0) + B.tiles.length;
    for (const u of chk.missFiles) { const L = u.includes('/data/osm/') ? 'lifts & runs' : u.includes('/data/trailmaps/') ? 'trail map pages' : 'overview'; by[L] = (by[L] || 0) + 1; }
    const total = chk.total;
    let osm = 'missing';
    const of = (a.files || []).find(f => f.startsWith('data/osm/'));
    if (of) { try { const r = await files.match(BASE + of); if (r) { const fs = (await r.json()).features; const n = k => fs.filter(f => f.properties.kind === k).length; osm = `${n('lift')} lifts, ${n('run')} runs, ${n('ski_area')} outline${n('ski_area') === 1 ? '' : 's'}`; } } catch (e) { osm = 'unreadable'; } }
    const missing = chk.missing;
    const ok = !missing && !broken && osm !== 'missing' && osm !== 'unreadable';
    if (!ok && !broken && isLegacy(a, rec)) { rows.push(`<li class="${v1bad ? 'bad' : 'warn'}"><b>${a.name}</b>: stored the old way${v1bad ? `, and ${v1bad} of its ${v1.length} old-format blocks don't read back on this phone (those tiles show blurry or without contours)` : ''}. On wifi tap Download / resume once to repack it${v1bad ? ' (it downloads what won\'t read back)' : ''}, then Self-check again.</li>`); continue; }
    const miss = Object.entries(by).map(([k, v]) => `${v.toLocaleString()} ${k}`).join(', ');
    rows.push(`<li class="${ok ? 'ok' : 'bad'}"><b>${a.name}</b>: ${ok ? 'all ' + total.toLocaleString() + ' tiles and files stored ✓' : damaged ? `${damaged.toLocaleString()} damaged tile${damaged === 1 ? '' : 's'} found and removed (${Object.entries(dmg).map(([k, v]) => `${v} ${LAYER_NAMES[k] || k}`).join(', ')}): they drew blurry or without contours. On wifi tap Download / resume: it re-fetches only the tiles not stored (about ${Math.max(1, Math.round(damaged * 0.03))} MB here), then Self-check again` : `MISSING ${missing.toLocaleString()} of ${total.toLocaleString()}${miss ? ` (${miss})` : ''}${broken ? `; ${broken} stored block(s) incomplete or unreadable, now marked missing` : ''}: tap Download / resume`}<br><span class="small">Lifts &amp; runs: ${osm}</span></li>`);
  }
  if (!any) rows.push('<li class="bad">No areas downloaded yet.</li>');
  // Official trail maps: built-in pages are checked with each area above; here, maps added on this phone and coverage.
  try {
    const tms = await idb.all('trailmaps'); let bad = 0;
    for (const t of tms) { try { for (const b of t.pages) { if (!b || !b.size) { bad++; break; } const bm = await createImageBitmap(b.slice(0, b.size, b.type)); bm.close && bm.close(); } } catch (e) { bad++; } }
    const mine = Object.fromEntries(tms.map(t => [t.id, t])), cur = seasonStart(seasonNow());
    const main = (r) => mine[r.id] || (TRAILMAPS[r.id] || [])[0];
    const none = allResorts().filter(r => !main(r)).map(r => r.name);
    const old = allResorts().filter(r => { const m = main(r); if (!m) return false; const s = seasonStart(m.season); return s === null || s < cur; }).map(r => r.name);
    const nb = allResorts().filter(r => (TRAILMAPS[r.id] || []).length).length;
    rows.push(`<li class="${bad ? 'bad' : (none.length || old.length ? 'warn' : 'ok')}">Trail maps: ${nb} built in${tms.length ? `, ${tms.length} added on this phone` : ''}${bad ? `; ${bad} added map(s) won't open: add again` : ''}${old.length ? `<br><span class="small">Older season or unknown: ${old.join(', ')}</span>` : ''}${none.length ? `<br><span class="small">No map for: ${none.join(', ')}</span>` : ''}</li>`);
  } catch (e) { rows.push('<li class="bad">Trail maps: could not read</li>'); }
  out.innerHTML = `<ul class="sclist">${rows.join('')}</ul><p class="small">Checked ${new Date().toLocaleTimeString()}. This reads what is stored on this phone, the same files the map uses with no signal.</p>`;
}

/* ------------------------------------------------------------ official trail maps (built in, or added on the phone; full-screen viewer) */
// Built-in maps: data/trailmaps.json (made by build/trailmaps.py), one list per resort, first = main map, then extras.
// Their page images are stored with the area download. A map the user adds on the phone (IndexedDB) replaces the main one.
let TRAILMAPS = {};
async function loadTrailmapList() {
  try { TRAILMAPS = await (await fetch(BASE + 'data/trailmaps.json')).json(); } catch (e) { TRAILMAPS = {}; }
  // Add each resort's map pages to its area's download, so they are stored, counted and checked with the tiles.
  for (const a of MANIFEST.areas) {
    const have = new Set(a.files || []), seen = new Map();
    for (const r of a.resorts) for (const m of TRAILMAPS[r.id] || []) for (const pg of m.pages) if (!have.has(pg.url)) seen.set(pg.url, pg.bytes || 0);
    a.files = [...(a.files || []), ...seen.keys()];
    a.bytes_total_est = (a.bytes_total_est || 0) + [...seen.values()].reduce((x, y) => x + y, 0);
  }
}
const TM_MAX_SIDE = 4096, TM_MAX_PX = 16e6, TM_MAX_PAGES = 4;   // readable when zoomed, inside iPhone's canvas limit
function seasonNow(d = new Date()) { const y = d.getMonth() >= 5 ? d.getFullYear() : d.getFullYear() - 1; return `${y}-${String((y + 1) % 100).padStart(2, '0')}`; }
function seasonStart(s) { const m = /^(20\d\d)\s*[-–/]\s*(\d\d|20\d\d)$/.exec(String(s || '').trim()); return m ? +m[1] : null; }
function guessSeason(name) {
  const m = /(20\d\d)\s*[-_–]\s*(20)?(\d\d)(?!\d)/.exec(name); if (m && (+m[3]) === (+m[1] + 1) % 100) return `${m[1]}-${m[3]}`;
  const y = /(20\d\d)/.exec(name); return y ? `${y[1]}-${String((+y[1] + 1) % 100).padStart(2, '0')}` : '';
}
let pdfjsP = null;
function loadPdfjs() {
  if (!pdfjsP) pdfjsP = new Promise((res, rej) => {
    const s = document.createElement('script'); s.src = BASE + 'vendor/pdfjs/pdf.min.js';
    s.onload = () => { window.pdfjsLib.GlobalWorkerOptions.workerSrc = BASE + 'vendor/pdfjs/pdf.worker.min.js'; res(window.pdfjsLib); };
    s.onerror = () => { pdfjsP = null; rej(new Error('PDF reader not available offline: connect to the internet once, or add the map as a picture')); };
    document.head.appendChild(s);
  });
  return pdfjsP;
}
function canvasBlob(cv) { return new Promise((res, rej) => cv.toBlob(b => b ? res(b) : rej(new Error('could not encode image')), 'image/jpeg', 0.85)); }
function fitSize(w, h) { let k = Math.min(1, TM_MAX_SIDE / Math.max(w, h)); k = Math.min(k, Math.sqrt(TM_MAX_PX / (w * h))); return [Math.round(w * k), Math.round(h * k)]; }
async function trailmapPages(file, progress) {
  const isPdf = file.type === 'application/pdf' || /\.pdf$/i.test(file.name);
  if (isPdf) {
    const lib = await loadPdfjs();
    const pdf = await lib.getDocument({ data: new Uint8Array(await file.arrayBuffer()), cMapUrl: BASE + 'vendor/pdfjs/cmaps/', cMapPacked: true, standardFontDataUrl: BASE + 'vendor/pdfjs/standard_fonts/' }).promise;
    const out = [], n = Math.min(pdf.numPages, TM_MAX_PAGES);
    for (let i = 1; i <= n; i++) {
      progress(`Converting page ${i} of ${n}…`);
      const page = await pdf.getPage(i); const v1 = page.getViewport({ scale: 1 });
      const [w, h] = fitSize(v1.width * 8, v1.height * 8);   // ask for up to 8x, capped by fitSize
      const vp = page.getViewport({ scale: w / v1.width });
      const cv = document.createElement('canvas'); cv.width = Math.round(vp.width); cv.height = Math.round(vp.height);
      const cx = cv.getContext('2d'); cx.fillStyle = '#fff'; cx.fillRect(0, 0, cv.width, cv.height);
      await page.render({ canvasContext: cx, viewport: vp }).promise;
      out.push({ blob: await canvasBlob(cv), w: cv.width, h: cv.height });
      cv.width = cv.height = 0; page.cleanup();
    }
    await pdf.destroy();
    return { pages: out, more: pdf.numPages > n ? pdf.numPages : 0 };
  }
  if (!/^image\//.test(file.type) && !/\.(jpe?g|png|webp|heic|gif)$/i.test(file.name)) throw new Error('choose a PDF or a picture');
  progress('Reading picture…');
  const url = URL.createObjectURL(file);
  try {
    const img = new Image(); img.src = url; await img.decode();
    const [w, h] = fitSize(img.naturalWidth, img.naturalHeight);
    if (w === img.naturalWidth && /jpe?g|png|webp/.test(file.type) && file.size < 12e6) return { pages: [{ blob: file, w, h }], more: 0 };
    const cv = document.createElement('canvas'); cv.width = w; cv.height = h; const cx = cv.getContext('2d');
    cx.fillStyle = '#fff'; cx.fillRect(0, 0, w, h); cx.drawImage(img, 0, 0, w, h);
    const blob = await canvasBlob(cv); cv.width = cv.height = 0;
    return { pages: [{ blob, w, h }], more: 0 };
  } finally { URL.revokeObjectURL(url); }
}
async function addTrailmap(r, file) {
  const st = document.getElementById('tm-status'); const say = (t) => { st.textContent = t; };
  try {
    const { pages, more } = await trailmapPages(file, say);
    const season = prompt(`Season printed on the ${r.name} map, for example ${seasonNow()}. Leave blank if it doesn't say.`, guessSeason(file.name));
    if (season === null) { say('Not added.'); return; }
    const rec = { id: r.id, name: file.name, season: season.trim(), pages: pages.map(p => p.blob), dims: pages.map(p => [p.w, p.h]),
      bytes: pages.reduce((s, p) => s + p.blob.size, 0), added: Date.now() };
    await idb.put('trailmaps', rec);
    say(`${r.name}: trail map stored (${pages.length} page${pages.length > 1 ? 's' : ''}, ${fmtMB(rec.bytes)})${more ? `. The file has ${more} pages; the first ${TM_MAX_PAGES} were kept` : ''}.`);
  } catch (e) {
    say(e && e.name === 'QuotaExceededError' ? 'Phone storage is full: free up space, then try again.' : `${r.name}: could not add that file (${e.message || e}).`);
  }
  renderTrailmaps();
}
async function renderTrailmaps() {
  const box = document.getElementById('tm-list'); if (!box) return;
  const have = Object.fromEntries((await idb.all('trailmaps').catch(() => [])).map(t => [t.id, t]));
  const cur = seasonStart(seasonNow());
  let nb = 0, nu = 0, bytes = 0;
  box.innerHTML = '';
  for (const a of MANIFEST.areas) for (const r of a.resorts) {
    const t = have[r.id], bi = (TRAILMAPS[r.id] || [])[0];
    if (t) { nu++; bytes += t.bytes || 0; } if (bi) nb++;
    const m = t || bi, ss = m && seasonStart(m.season), old = m && (ss === null || ss < cur);
    const what = t ? `Your map: ${t.season ? esc(t.season) : 'season unknown'}${old ? ' (older)' : ''} · ${fmtMB(t.bytes || 0)}${bi ? ' (replaces the built-in one)' : ''}`
      : bi ? `Built in: ${esc(bi.season || 'season unknown')}${old ? ' (older)' : ''} · ${esc(bi.domain || 'source not confirmed')}${(TRAILMAPS[r.id] || []).length > 1 ? ` · +${TRAILMAPS[r.id].length - 1} more` : ''}`
      : 'No trail map stored';
    const row = document.createElement('div'); row.className = 'tmrow';
    row.innerHTML = `<div class="tmname"><b>${esc(r.name)}</b> <span class="${m ? (old ? 'old' : 'ok') : 'none'}">${what}</span></div>
      <div class="btns">${m ? '<button data-a="view">View</button>' : ''}<label class="filebtn">${m ? 'Replace' : 'Add'}<input type="file" accept="application/pdf,image/*,.pdf"></label>${t ? `<button data-a="del">${bi ? 'Use built-in' : 'Remove'}</button>` : ''}</div>`;
    row.querySelector('input').onchange = (e) => { const f = e.target.files[0]; e.target.value = ''; if (f) addTrailmap(r, f); };
    const v = row.querySelector('[data-a=view]'); if (v) v.onclick = () => { hide('storage'); openTrailmap(r.id); };
    const d = row.querySelector('[data-a=del]'); if (d) d.onclick = async () => { if (confirm(bi ? `Remove your ${r.name} map and go back to the built-in one?` : `Remove the ${r.name} trail map from this phone?`)) { await idb.del('trailmaps', r.id); renderTrailmaps(); } };
    box.appendChild(row);
  }
  document.getElementById('tm-count').textContent = `${nb} of ${allResorts().length} built in${nu ? `, ${nu} added on this phone (${fmtMB(bytes)})` : ''}`;
}

// Full-screen viewer: one finger pans, two fingers zoom, double tap zooms in or back out.
const tmv = { r: null, sheets: [], i: 0, rec: null, url: null, s: 1, x: 0, y: 0, fit: 1, iw: 0, ih: 0, pts: new Map(), last: null, tap: 0 };
function currentResortId() { const v = document.getElementById('resort').value; if (v) return v; const n = nearestResort(); return n ? n.r.id : allResorts()[0].id; }
// Every page the viewer can show for one resort: your own map (if added) in place of the built-in main map, then the extras.
async function trailmapSheets(id) {
  const r = allResorts().find(x => x.id === id), mine = await idb.get('trailmaps', id).catch(() => null), built = TRAILMAPS[id] || [];
  const maps = [];
  if (mine && mine.pages && mine.pages.length) maps.push({ mine: true, season: mine.season, file: mine.name, pages: mine.pages.map((b, k) => ({ blob: b, w: (mine.dims || [])[k]?.[0], h: (mine.dims || [])[k]?.[1] })) });
  else if (built[0]) maps.push(built[0]);
  maps.push(...built.slice(1));
  const out = [];
  for (const m of maps) m.pages.forEach((pg, k) => out.push({ r, m, pg, k, n: m.pages.length }));
  return out;
}
function credit(r, m) {
  if (m.mine) return `${r.name} · Added on this phone${m.file ? ` (${m.file})` : ''}`;
  const who = m.official === false ? `Trail map, © ${m.holder} (not the resort's own)` : `Official trail map, © ${m.holder}`;
  return `${r.name}${m.label ? `: ${m.label}` : ''} · ${who} · ${m.domain || 'source site not confirmed'}`;
}
async function openTrailmap(id) {
  id = id || currentResortId();
  const sel = document.getElementById('tm-resort');
  if (!sel.options.length) for (const r of allResorts()) { const o = document.createElement('option'); o.value = r.id; o.textContent = r.name; sel.appendChild(o); }
  sel.value = id;
  const mine = new Set((await idb.all('trailmaps').catch(() => [])).map(t => t.id));
  for (const o of sel.options) o.textContent = allResorts().find(r => r.id === o.value).name + (mine.has(o.value) || (TRAILMAPS[o.value] || []).length ? '' : ' (none)');
  show('tmview'); await showTrailmap(id, 0);
}
async function showTrailmap(id, i) {
  const r = allResorts().find(x => x.id === id); tmv.r = r;
  tmv.sheets = await trailmapSheets(id); tmv.i = i; const sh = tmv.sheets[i]; tmv.rec = sh || null;
  const img = document.getElementById('tm-img'), empty = document.getElementById('tm-empty'), seas = document.getElementById('tm-season'), pg = document.getElementById('tm-page'), cr = document.getElementById('tm-credit');
  if (tmv.url) { URL.revokeObjectURL(tmv.url); tmv.url = null; }
  if (!sh) {
    img.hidden = true; img.removeAttribute('src'); seas.hidden = true; cr.hidden = true; pg.hidden = true; empty.hidden = false;
    document.getElementById('tm-empty-title').textContent = `No trail map stored for ${r.name}.`; document.getElementById('tm-empty-hint').textContent = `Save the resort's map on this phone, then add it under Offline, Official trail maps.`; return;
  }
  empty.hidden = true; img.hidden = false;
  // Season always on screen, so an old map is obvious; the credit line names the map's owner and source.
  const ss = seasonStart(sh.m.season), cur = seasonStart(seasonNow()), old = ss === null || ss < cur;
  seas.hidden = false; seas.className = old ? 'old' : '';
  seas.textContent = (ss === null ? `Season unknown: check this map against the resort's current map and signs.`
    : old ? `Season ${sh.m.season}: older map. This season is ${seasonNow()}; lifts, runs and closed areas may have changed.`
    : `Season ${sh.m.season} (current)`) + (sh.m.note ? ` ${sh.m.note}` : '');
  cr.hidden = false; cr.textContent = credit(r, sh.m) + (sh.n > 1 ? ` · page ${sh.k + 1} of ${sh.n}` : '');
  pg.hidden = tmv.sheets.length < 2; pg.textContent = `${i + 1}/${tmv.sheets.length}`;
  let src;
  if (sh.pg.blob) { tmv.url = URL.createObjectURL(sh.pg.blob); src = tmv.url; } else src = BASE + sh.pg.url;
  tmv.iw = sh.pg.w || 0; tmv.ih = sh.pg.h || 0;
  img.src = src;
  try { await img.decode(); }
  catch (e) {
    if (tmv.rec !== sh) return;
    img.hidden = true; empty.hidden = false; document.getElementById('tm-empty-title').textContent = `The ${r.name} trail map isn't downloaded yet.`;
    const a = MANIFEST.areas.find(x => x.resorts.some(y => y.id === r.id));
    document.getElementById('tm-empty-hint').textContent = `This map is part of the ${a ? a.name : ''} download and isn't stored on this phone yet. Tap Offline and download that area on wifi.`;
    return;
  }
  if (tmv.rec !== sh) return;
  tmv.iw = img.naturalWidth || tmv.iw; tmv.ih = img.naturalHeight || tmv.ih;
  tmFit();
}
function tmBox() { return document.getElementById('tm-stage').getBoundingClientRect(); }
function tmFit() { const b = tmBox(); tmv.fit = Math.min(b.width / tmv.iw, b.height / tmv.ih); tmv.s = tmv.fit; tmv.x = (b.width - tmv.iw * tmv.s) / 2; tmv.y = (b.height - tmv.ih * tmv.s) / 2; tmApply(); }
function tmClamp() {
  const b = tmBox(), max = Math.max(tmv.fit * 4, 1.5);
  tmv.s = Math.min(Math.max(tmv.s, tmv.fit), max);
  const w = tmv.iw * tmv.s, h = tmv.ih * tmv.s;
  tmv.x = w <= b.width ? (b.width - w) / 2 : Math.min(0, Math.max(b.width - w, tmv.x));
  tmv.y = h <= b.height ? (b.height - h) / 2 : Math.min(0, Math.max(b.height - h, tmv.y));
}
function tmApply() { tmClamp(); document.getElementById('tm-img').style.transform = `translate(${tmv.x}px,${tmv.y}px) scale(${tmv.s})`; }
function tmZoomAt(px, py, k) { const s2 = Math.min(Math.max(tmv.s * k, tmv.fit), Math.max(tmv.fit * 4, 1.5)); k = s2 / tmv.s; tmv.x = px - (px - tmv.x) * k; tmv.y = py - (py - tmv.y) * k; tmv.s = s2; tmApply(); }
function tmGesture() { const p = [...tmv.pts.values()]; if (p.length < 2) return p[0] ? { x: p[0].x, y: p[0].y, d: 0 } : null; return { x: (p[0].x + p[1].x) / 2, y: (p[0].y + p[1].y) / 2, d: Math.hypot(p[0].x - p[1].x, p[0].y - p[1].y) }; }
function initTrailmapViewer() {
  const st = document.getElementById('tm-stage');
  const local = (e) => { const b = tmBox(); return { x: e.clientX - b.left, y: e.clientY - b.top }; };
  st.addEventListener('pointerdown', (e) => {
    if (!tmv.rec) return; st.setPointerCapture(e.pointerId); tmv.pts.set(e.pointerId, local(e)); tmv.last = tmGesture();
    if (tmv.pts.size === 1) { const now = Date.now(), p = local(e); if (now - tmv.tap < 300) { tmv.s > tmv.fit * 1.2 ? tmFit() : tmZoomAt(p.x, p.y, 3); tmv.tap = 0; } else tmv.tap = now; }
  });
  st.addEventListener('pointermove', (e) => {
    if (!tmv.pts.has(e.pointerId)) return; tmv.pts.set(e.pointerId, local(e));
    const g = tmGesture(), l = tmv.last; if (!g || !l) return;
    if (g.d && l.d) { const k = g.d / l.d; tmv.x = g.x - (l.x - tmv.x) * k; tmv.y = g.y - (l.y - tmv.y) * k; tmv.s *= k; }
    else { tmv.x += g.x - l.x; tmv.y += g.y - l.y; }
    tmv.last = g; tmApply();
  });
  const up = (e) => { tmv.pts.delete(e.pointerId); tmv.last = tmGesture(); };
  st.addEventListener('pointerup', up); st.addEventListener('pointercancel', up);
  st.addEventListener('wheel', (e) => { e.preventDefault(); const p = local(e); tmZoomAt(p.x, p.y, Math.exp(-e.deltaY / 300)); }, { passive: false });
  addEventListener('resize', () => { if (!document.getElementById('tmview').hidden && tmv.rec) tmFit(); });
  document.getElementById('tm-close').onclick = () => { hide('tmview'); if (tmv.url) { URL.revokeObjectURL(tmv.url); tmv.url = null; } document.getElementById('tm-img').removeAttribute('src'); };
  document.getElementById('tm-resort').onchange = (e) => showTrailmap(e.target.value, 0);
  document.getElementById('tm-page').onclick = () => { if (tmv.sheets.length > 1) showTrailmap(tmv.r.id, (tmv.i + 1) % tmv.sheets.length); };
  document.getElementById('tm-add').onclick = () => { hide('tmview'); show('storage'); renderStorage(); renderTrailmaps().then(() => document.getElementById('tm-sec').scrollIntoView()); };
}

/* ------------------------------------------------------------ UI */
function show(id) { document.getElementById(id).hidden = false; }
function hide(id) { document.getElementById(id).hidden = true; }

function fillResorts() {
  const sel = document.getElementById('resort');
  sel.innerHTML = '<option value="">Resort…</option>';
  const regions = {};
  for (const a of MANIFEST.areas) for (const r of a.resorts) (regions[r.region] ||= []).push({ ...r, area: a });
  for (const [reg, rs] of Object.entries(regions)) {
    const g = document.createElement('optgroup'); g.label = reg;
    for (const r of rs) { const o = document.createElement('option'); o.value = r.id; o.textContent = r.name; g.appendChild(o); }
    sel.appendChild(g);
  }
  sel.onchange = () => {
    const r = Object.values(regions).flat().find(x => x.id === sel.value); if (!r) return;
    endFlyIn(); menuHold = r.id; map.flyTo({ center: [r.center[1], r.center[0]], zoom: 14 }); follow = false; document.getElementById('btn-centre').classList.remove('on');
  };
}

async function init() {
  MANIFEST = await (await fetch(BASE + 'data/areas.json')).json();
  await loadTrailmapList();
  map = new maplibregl.Map({
    container: 'map', style: buildStyle(),
    center: JAPAN_VIEW.center, zoom: JAPAN_VIEW.zoom,   // opens over Japan; flies to the start resort after the first screen
    minZoom: 5, maxZoom: 20, maxPitch: 0, pitchWithRotate: false, touchPitch: false, attributionControl: false,
  });
  // Two-finger rotate is on; the compass button shows the bearing and snaps back to north.
  const scale = new maplibregl.ScaleControl({ unit: 'metric', maxWidth: 90 });
  map.addControl(scale, 'bottom-left');
  document.getElementById('scalehost').appendChild(scale._container);
  map.on('rotate', showBearing);
  map.on('rotatestart', (e) => { if (e.originalEvent && headingUp) setHeadingUp(false); });
  map.on('movestart', (e) => { if (e.originalEvent) menuHold = null; });   // the user's own pan, zoom or rotate
  map.on('moveend', nameMapCentre);
  map.on('dragstart', () => { follow = false; document.getElementById('btn-centre').classList.remove('on'); });
  map.on('error', () => {}); // missing tiles offline are expected outside stored areas
  map.on('click', (e) => {
    if (draft) { draft.push([e.lngLat.lng, e.lngLat.lat]); setDraft(); return; }
    if (!showGuide) return;
    // points and gates first (they sit inside zones); otherwise the zone under the finger
    const hit = map.queryRenderedFeatures([[e.point.x - 12, e.point.y - 12], [e.point.x + 12, e.point.y + 12]], { layers: ['guide-pt', 'guide-gate'] });
    if (hit.length) { showGuideNote(hit[0]); return; }
    const z = map.queryRenderedFeatures(e.point, { layers: ['guide-zone-fill'] });
    if (z.length) showGuideNote(z[0], e.lngLat);
  });
  map.on('styleimagemissing', (e) => {
    if (e.id !== 'gate-ic' || map.hasImage('gate-ic')) return;
    const S = 56, cv = document.createElement('canvas'); cv.width = cv.height = S; const c = cv.getContext('2d');
    c.fillStyle = '#ffffff'; c.beginPath(); c.roundRect(1, 1, S - 2, S - 2, 12); c.fill();
    c.fillStyle = '#b35c00'; c.beginPath(); c.roundRect(5, 5, S - 10, S - 10, 9); c.fill();
    c.strokeStyle = '#ffffff'; c.lineWidth = 5; c.lineCap = 'round';
    c.beginPath(); c.moveTo(16, 14); c.lineTo(16, 42); c.moveTo(40, 14); c.lineTo(40, 42);   // posts
    c.moveTo(16, 22); c.lineTo(40, 22); c.moveTo(16, 32); c.lineTo(40, 32); c.stroke();      // bars
    map.addImage('gate-ic', c.getImageData(0, 0, S, S), { pixelRatio: 2 });
  });
  // First-load setup. MapLibre's 'load' can fail to fire offline when tiles for the view aren't stored, though the style
  // is ready; so also run on 'idle' or once the style reports loaded. Runs once.
  let setupDone = false;
  const firstLoad = () => { if (setupDone || !map.isStyleLoaded()) return; setupDone = true; mapLoaded(); applyMode(); loadLines(); loadOsm().finally(() => osmLoaded()); loadGuide(); loadTrack(); };
  map.on('load', firstLoad); map.on('idle', firstLoad);
  const poll = setInterval(() => { if (setupDone) clearInterval(poll); else firstLoad(); }, 500);
  window.__map = map;

  fillResorts();
  // Ask again at every launch for storage the browser won't clear when space runs low (also asked on download).
  (async () => { try { if (navigator.storage?.persist && !(await navigator.storage.persisted())) await navigator.storage.persist(); } catch (e) {} })();
  document.querySelectorAll('#layerseg button').forEach(b => b.onclick = () => { mode = b.dataset.layer; LS.setItem('modeUser', '1'); applyMode(); });
  document.getElementById('btn-osm').onclick = () => { showOsm = !showOsm; applyMode(); };
  document.getElementById('btn-guide').onclick = () => { showGuide = !showGuide; applyMode(); };
  document.getElementById('btn-skiarea').onclick = () => {
    if (!showSkiArea && !LS.getItem('skiareaSeen')) {
      LS.setItem('skiareaSeen', '1');
      alert('Approximate ski area (OpenStreetMap), not the patrolled boundary.\n\nVolunteers drew these outlines. Inside the line does not mean in bounds or controlled, and outside does not mean closed. Follow the resort\'s own signs, ropes and gates.');
    }
    showSkiArea = !showSkiArea; LS.setItem('skiareaUser', '1'); applyMode();
  };
  document.getElementById('btn-slope').onclick = () => { showSlope = !showSlope; applyMode(); };
  document.getElementById('btn-dark').onclick = () => { darkMap = !darkMap; applyMode(); };
  document.getElementById('btn-saver').onclick = () => { batterySaver = !batterySaver; applyMode(); if (gpsStarted) startGps(); };
  document.getElementById('tr-toggle').onclick = () => userSetTracking(!tracking);
  document.getElementById('btn-rec').onclick = () => userSetTracking(!tracking);
  renderRec();
  document.getElementById('tr-export').onclick = exportTrack;
  document.getElementById('tr-clear').onclick = clearTrack;
  document.getElementById('st-selfcheck').onclick = selfCheck;
  document.getElementById('tr-toggle').classList.toggle('on', tracking);
  document.getElementById('lg-info').onclick = () => { const h = document.querySelector('#slopelegend .hint2'); h.hidden = !h.hidden; document.getElementById('lg-info').setAttribute('aria-expanded', String(!h.hidden)); };
  document.getElementById('btn-awake').onclick = () => { awakeForTrack = false; setAwake(!awake); };
  document.getElementById('btn-share').onclick = openShare;
  const ro = document.getElementById('readout');
  ro.onclick = () => { const m = document.getElementById('ro-more'); m.hidden = !m.hidden; const f = window.__fit; if (f) document.getElementById('ro-fit').textContent = `Display: screen ${f.screen}, window ${f.inner}, using ${f.used} px tall${f.standalone ? ' (home-screen app)' : ''}`; ro.setAttribute('aria-expanded', String(!m.hidden)); };
  const op = document.getElementById('opacity'); op.value = contourOpacity; document.getElementById('opacityval').textContent = contourOpacity + '%';
  op.oninput = () => { contourOpacity = +op.value; document.getElementById('opacityval').textContent = op.value + '%'; LS.setItem('opacity', op.value); applyMode(); };

  document.getElementById('intro-ok').onclick = () => launch(true);
  if (introSeenToday) launch(false);
  // Tap or drag on the map during the fly-in skips it.
  ['pointerdown', 'wheel'].forEach(t => map.getCanvasContainer().addEventListener(t, skipFlyIn, { capture: true, passive: true }));
  setTimeout(() => prefetchOverview(), 4000);
  // If location was allowed before, start GPS now, behind the first screen, so a fix may be ready by OK.
  // (No prompt is shown this way; a first-time prompt still waits for OK.)
  try { navigator.permissions?.query({ name: 'geolocation' }).then(p => { if (p.state === 'granted' && !gpsStarted) startGps(); }, () => {}); } catch (e) {}
  const hs = document.getElementById('homeresort');
  hs.innerHTML = allResorts().map(r => `<option value="${r.id}">${esc(r.name)}</option>`).join(''); hs.value = homeResort().id;
  hs.onchange = () => LS.setItem(HOME_KEY, hs.value);
  document.getElementById('btn-centre').onclick = centreOnMe;
  document.getElementById('btn-compass').onclick = onCompassBtn;
  document.getElementById('btn-layers').onclick = () => show('layers');
  document.getElementById('btn-trailmap').onclick = () => { hide('layers'); openTrailmap(); };
  initTrailmapViewer();
  document.getElementById('btn-storage').onclick = async () => { show('storage'); renderTrailmaps(); await renderStorage(); checkAll(); };
  document.getElementById('btn-lines').onclick = () => { show('lines'); refreshLines(); };
  document.querySelectorAll('[data-close]').forEach(b => b.onclick = () => hide(b.dataset.close));
  // Tap the dimmed area outside a panel to close it (not the first-screen notice, which needs its button).
  document.querySelectorAll('.modal').forEach(m => { if (m.id !== 'intro') m.addEventListener('click', (e) => { if (e.target === m) hide(m.id); }); });
  document.getElementById('attrib-more').onclick = (e) => { e.preventDefault(); show('help'); };
  document.getElementById('help-sources').onclick = (e) => { e.preventDefault(); hide('help'); show('sources'); };
  document.getElementById('intro-help').onclick = () => show('help');
  document.getElementById('btn-help').onclick = () => show('help');
  document.getElementById('layers-help').onclick = () => { hide('layers'); show('help'); };
  document.getElementById('st-download').onclick = async () => {
    const ids = []; for (const a of MANIFEST.areas) if ((await storedRecord(a.id)).selected) ids.push(a.id);
    if (!ids.length) { setStatus('Tick the areas you want first.'); return; }
    downloadAreas(ids);
  };
  document.getElementById('st-verify').onclick = checkAll;
  document.getElementById('st-stop').onclick = () => { if (dlAbort) dlAbort.stop = true; };
  document.getElementById('ln-draw').onclick = startDraw;
  document.getElementById('ln-file').onchange = (e) => { importFiles([...e.target.files]); e.target.value = ''; };
  document.getElementById('draw-undo').onclick = () => { draft.pop(); setDraft(); };
  document.getElementById('draw-cancel').onclick = endDraw;
  document.getElementById('draw-finish').onclick = async () => {
    if (!draft || draft.length < 2) { endDraw(); return; }
    const name = prompt('Name this line', 'Line ' + new Date().toLocaleString()) || 'Line';
    const rec = { id: 'l' + Date.now(), name, coords: draft.slice(), color: '#e6007e', created: Date.now() };
    await idb.put('lines', rec); lines.push(rec); endDraw(); refreshLines();
  };

  // On start-up, check stored areas so a warning shows if anything is missing.
  setTimeout(startupCheck, 1500);
}

// iOS Safari: stop its own pinch/rotate gesture handling so MapLibre gets two-finger rotate.
['gesturestart', 'gesturechange', 'gestureend'].forEach(t => document.addEventListener(t, e => e.preventDefault(), { passive: false }));
if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js', { updateViaCache: 'none' });
init();
window.__appStarted = 1; window.__bootTry && window.__bootTry();   // lift the opening screen (index.html)
