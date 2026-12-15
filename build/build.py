#!/usr/bin/env python3
"""Build script for the offline ski touring map.

Reads resorts.json and produces, under app/data/:
  * contours/{z}/{x}/{y}.pbf   vector contour tiles (10 m lines, 50 m index lines, elevation attribute)
  * areas.json                 download areas: outline, resort list, per-layer tile lists, sizes
  * resorts.geojson            area outlines for drawing on the map

Elevation source: GSI elevation tiles (DEM5A laser 5 m, then DEM5B, DEM5C, then DEM10B to fill gaps).
Lift extents: GSI vector tiles (experimental_bvmap) railway layer, which carries ropeways/lifts.

Usage:  python3 build/build.py [--areas id1,id2] [--no-sizes]
Network politeness: one request at a time with a short pause (GSI asks users not to load the server
heavily; it publishes no numeric limit). Everything is cached in build/cache/ so reruns are cheap.
"""
import argparse, io, json, math, os, random, sys, time, urllib.request, urllib.error

import numpy as np
from PIL import Image
import mapbox_vector_tile as mvt
from shapely.geometry import LineString, MultiLineString, MultiPoint, Point, Polygon, box, mapping, shape
from shapely.ops import unary_union, transform
from shapely import simplify as shp_simplify
from skimage.measure import find_contours
from scipy.ndimage import gaussian_filter, distance_transform_edt
from shapely.strtree import STRtree
from pyproj import Transformer

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
CACHE = os.path.join(ROOT, "build", "cache")
OUT = os.path.join(ROOT, "app", "data")
GSI = "https://cyberjapandata.gsi.go.jp/xyz"
UA = {"User-Agent": "ski-tour-map-build/1.0 (personal offline map; polite single-thread)"}
PAUSE = 0.15  # seconds between uncached requests

# Raster layers the phone downloads straight from GSI into Cache Storage.
# (name, url template, minzoom, maxzoom)  maxzoom = the source's own max.
LAYERS = {
    "photo":     (GSI + "/seamlessphoto/{z}/{x}/{y}.jpg", 10, 18),
    "hillshade": (GSI + "/hillshademap/{z}/{x}/{y}.png", 10, 16),
    "relief":    (GSI + "/relief/{z}/{x}/{y}.png", 10, 15),
    "dem5a":     (GSI + "/dem5a_png/{z}/{x}/{y}.png", 15, 15),   # for the altitude readout
    "dem":       (GSI + "/dem_png/{z}/{x}/{y}.png", 14, 14),     # DEM10B fallback for the readout
}
# Touring ring: each area reaches RING_M beyond the lift-served core (and around the resort's touring_points),
# with every layer at full detail except photo, which stops at RING_MAXZ outside the core to save storage.
RING_M = 2000
RING_MAXZ = {"photo": 17}   # the app draws a missing z18 ring tile from its z17 parent (gsiphoto:// in app.js)
CONTOUR_MINZ, CONTOUR_MAXZ = 12, 15
DEM_Z = 15
INTERVAL, INDEX = 10, 50


# ---------------------------------------------------------------- tile maths
def lonlat_to_tilef(lon, lat, z):
    n = 2 ** z
    return (lon + 180) / 360 * n, (1 - math.asinh(math.tan(math.radians(lat))) / math.pi) / 2 * n

def tilef_to_lonlat(x, y, z):
    n = 2 ** z
    return x / n * 360 - 180, math.degrees(math.atan(math.sinh(math.pi * (1 - 2 * y / n))))

def tile_bounds(z, x, y):
    w, n_ = tilef_to_lonlat(x, y, z); e, s = tilef_to_lonlat(x + 1, y + 1, z)
    return w, s, e, n_

def tiles_for_polygon(poly, z):
    w, s, e, n_ = poly.bounds
    x0, y0 = lonlat_to_tilef(w, n_, z); x1, y1 = lonlat_to_tilef(e, s, z)
    out = []
    prep = poly.buffer(0)
    for y in range(int(y0), int(y1) + 1):
        row = [x for x in range(int(x0), int(x1) + 1) if prep.intersects(box(*tile_bounds(z, x, y)))]
        out += [(x, y) for x in row]
    return out

def runs(tiles, z):
    """Compact [z, y, x0, x1] runs for the manifest."""
    by = {}
    for x, y in tiles: by.setdefault(y, []).append(x)
    res = []
    for y in sorted(by):
        xs = sorted(by[y]); s = p = xs[0]
        for x in xs[1:]:
            if x == p + 1: p = x; continue
            res.append([z, y, s, p]); s = p = x
        res.append([z, y, s, p])
    return res


# ---------------------------------------------------------------- fetching
def fetch(url, cache_path):
    if os.path.exists(cache_path):
        with open(cache_path, "rb") as f: data = f.read()
        return None if data == b"" else data
    os.makedirs(os.path.dirname(cache_path), exist_ok=True)
    data = b""
    for attempt in range(4):
        try:
            with urllib.request.urlopen(urllib.request.Request(url, headers=UA), timeout=60) as r:
                data = r.read(); break
        except urllib.error.HTTPError as e:
            if e.code == 404: data = b""; break
            time.sleep(2 ** attempt)
        except Exception:
            time.sleep(2 ** attempt)
    else:
        raise RuntimeError("failed: " + url)
    with open(cache_path, "wb") as f: f.write(data)
    time.sleep(PAUSE)
    return None if data == b"" else data

def dem_tile(name, z, x, y):
    """Decode a GSI PNG elevation tile to float32 metres (NaN = no data)."""
    data = fetch(f"{GSI}/{name}/{z}/{x}/{y}.png", os.path.join(CACHE, name, str(z), str(x), f"{y}.png"))
    if data is None: return None
    a = np.asarray(Image.open(io.BytesIO(data)).convert("RGB"), dtype=np.int64)
    v = a[..., 0] * 65536 + a[..., 1] * 256 + a[..., 2]
    h = np.where(v < 2 ** 23, v, v - 2 ** 24).astype(np.float64) * 0.01
    h[v == 2 ** 23] = np.nan
    return h.astype(np.float32)


# ---------------------------------------------------------------- lifts
def lifts_in_bbox(bb):
    """Lift/ropeway lines from GSI vector tiles (z14) with a vertex inside bb = [south, west, north, east]."""
    z = 14
    s_, w, n_, e = bb
    x0, y0 = lonlat_to_tilef(w, n_, z); x1, y1 = lonlat_to_tilef(e, s_, z)
    lines = []
    for x in range(int(x0), int(x1) + 1):
        for y in range(int(y0), int(y1) + 1):
            data = fetch(f"{GSI}/experimental_bvmap/{z}/{x}/{y}.pbf",
                         os.path.join(CACHE, "bvmap", str(z), str(x), f"{y}.pbf"))
            if not data: continue
            for f in mvt.decode(data).get("railway", {}).get("features", []):
                if not str(f["properties"].get("rtCode", "")).startswith("40206"):  # 40206* = ropeways/lifts; 40201/40202 = railways
                    continue
                g = f["geometry"]
                parts = [g["coordinates"]] if g["type"] == "LineString" else g["coordinates"]
                for cs in parts:
                    pts = [tilef_to_lonlat(x + px / 4096, y + 1 - py / 4096, z) for px, py in cs]
                    if any(s_ <= p[1] <= n_ and w <= p[0] <= e for p in pts):
                        lines.append(pts)
    return lines


def local_proj(lat, lon):
    fwd = Transformer.from_crs("EPSG:4326", f"+proj=aeqd +lat_0={lat} +lon_0={lon} +units=m", always_xy=True)
    inv = Transformer.from_crs(f"+proj=aeqd +lat_0={lat} +lon_0={lon} +units=m", "EPSG:4326", always_xy=True)
    return fwd.transform, inv.transform


def resort_polygon(r, ring=False):
    """Core: lifts + centre + extra_points + exit roads, buffered buffer_m. Ring (ring=True): the same plus the
    resort's touring_points (summits reached on skins), buffered RING_M further."""
    lat, lon = r["center"]
    fwd, inv = local_proj(lat, lon)
    lifts = lifts_in_bbox(r["lift_bbox"])
    pts = [p for l in lifts for p in l] + [(lon, lat)] + [(p[1], p[0]) for p in r.get("extra_points", [])]
    if ring: pts += [(p[1], p[0]) for p in r.get("touring_points", [])]
    hull = transform(fwd, MultiPoint(pts).convex_hull)
    roads = [transform(fwd, LineString([(p[1], p[0]) for p in rd["line"]])) for rd in r.get("exit_roads", [])]
    poly = unary_union([hull] + roads).buffer(r.get("buffer_m", 1000) + (RING_M if ring else 0), quad_segs=8)
    return transform(inv, poly), len(lifts)


# ---------------------------------------------------------------- contours
def build_dem(poly, z=DEM_Z, pad=1):
    tiles = tiles_for_polygon(poly.buffer(0.004), z)
    xs = [t[0] for t in tiles]; ys = [t[1] for t in tiles]
    tx0, tx1, ty0, ty1 = min(xs) - pad, max(xs) + pad, min(ys) - pad, max(ys) + pad
    W, H = (tx1 - tx0 + 1) * 256, (ty1 - ty0 + 1) * 256
    dem = np.full((H, W), np.nan, np.float32)
    src = np.zeros((H, W), np.uint8)
    need = set(tiles) | {(x + dx, y + dy) for x, y in tiles for dx in (-1, 0, 1) for dy in (-1, 0, 1)}
    for i, (x, y) in enumerate(sorted(need)):
        sl = (slice((y - ty0) * 256, (y - ty0 + 1) * 256), slice((x - tx0) * 256, (x - tx0 + 1) * 256))
        for code, name in ((1, "dem5a_png"), (2, "dem5b_png"), (3, "dem5c_png")):
            h = dem_tile(name, z, x, y)
            if h is None: continue
            blk = dem[sl]; m = np.isnan(blk) & ~np.isnan(h)
            blk[m] = h[m]; src[sl][m] = code
            if not np.isnan(blk).any(): break
        if np.isnan(dem[sl]).any():  # DEM10B at z14, upsampled bilinearly
            h = dem_tile("dem_png", 14, x // 2, y // 2)
            if h is not None:
                qy, qx = (y % 2) * 128, (x % 2) * 128
                q = h[max(qy - 1, 0):qy + 129, max(qx - 1, 0):qx + 129]
                up = np.asarray(Image.fromarray(q).resize((q.shape[1] * 2, q.shape[0] * 2), Image.BILINEAR))
                oy, ox = (2 if qy > 0 else 0), (2 if qx > 0 else 0)
                up = up[oy:oy + 256, ox:ox + 256]
                blk = dem[sl]; m = np.isnan(blk) & ~np.isnan(up)
                blk[m] = up[m]; src[sl][m] = 4
        if i % 50 == 0: print(f"    DEM tiles {i}/{len(need)}", flush=True)
    return dem, src, (tx0, ty0)


def contours_from_dem(dem, origin, z=DEM_Z, sigma=1.2):
    tx0, ty0 = origin
    # Fill no-data with the NEAREST real elevation (not a constant), so smoothing can't create a fake
    # cliff along the data edge (which drew as bundles of straight contour lines).
    nan = np.isnan(dem)
    if nan.any():
        idx = distance_transform_edt(nan, return_distances=False, return_indices=True)
        filled = dem[tuple(idx)]
    else:
        filled = dem
    sm = gaussian_filter(filled, sigma)
    sm[np.isnan(dem)] = np.nan
    valid = ~np.isnan(sm)
    lo = math.floor(np.nanmin(sm) / INTERVAL) * INTERVAL
    hi = math.ceil(np.nanmax(sm) / INTERVAL) * INTERVAL
    feats = []
    for lev in range(int(lo), int(hi) + 1, INTERVAL):
        for c in find_contours(sm, lev, mask=valid):
            if len(c) < 4: continue
            # pixel centres -> fractional tile coords at z -> lon/lat
            fx = tx0 + (c[:, 1] + 0.5) / 256; fy = ty0 + (c[:, 0] + 0.5) / 256
            ls = LineString([tilef_to_lonlat(a, b, z) for a, b in zip(fx, fy)])
            if ls.is_closed and ls.length < 0.0004:  # drop tiny closed rings (< ~40 m perimeter): DEM noise
                continue
            feats.append((lev, ls))
    return feats


def mercator(lon, lat):
    return lon * 20037508.342789244 / 180, math.log(math.tan(math.pi / 4 + math.radians(lat) / 2)) * 6378137

def write_contour_tiles(feats, areas_poly, done):
    clip = transform(_merc_arr, areas_poly)   # contours end at the download-area outline
    mfeats = []
    for lev, ls in feats:
        g = transform(_merc_arr, ls).intersection(clip)
        if not g.is_empty: mfeats.append((lev, g))
    per_zoom = {}
    for z in range(CONTOUR_MINZ, CONTOUR_MAXZ + 1):
        tiles = tiles_for_polygon(areas_poly, z)
        tol = 40075016.0 / (2 ** z) / 4096 * 1.0   # ~1 tile unit
        if z < 14: tol *= 2
        zf = [(lev, shp_simplify(g, tol)) for lev, g in mfeats if (z >= 13 or lev % INDEX == 0)]
        tree = STRtree([g for _, g in zf])
        n = 0; size = 0
        for x, y in tiles:
            key = (z, x, y)
            if key in done: continue
            w, s, e, nn = tile_bounds(z, x, y)
            mx0, my0 = mercator(w, s); mx1, my1 = mercator(e, nn)
            bufw = (mx1 - mx0) * 64 / 4096
            clipbox = box(mx0 - bufw, my0 - bufw, mx1 + bufw, my1 + bufw)
            out = []
            for i in tree.query(clipbox):
                lev, g = zf[i]
                cg = g.intersection(clipbox)
                if cg.is_empty: continue
                cg = transform(lambda xs, ys, zs=None: ((np.asarray(xs) - mx0) / (mx1 - mx0) * 4096,
                                                        (my1 - np.asarray(ys)) / (my1 - my0) * 4096), cg)
                if cg.geom_type not in ("LineString", "MultiLineString"):
                    parts = [p for p in getattr(cg, "geoms", []) if p.geom_type == "LineString"]
                    if not parts: continue
                    cg = MultiLineString(parts)
                out.append({"geometry": cg.wkt, "properties": {"ele": lev, "idx": 1 if lev % INDEX == 0 else 0}})
            if not out: continue
            pbf = mvt.encode({"name": "contour", "features": out},
                             default_options={"y_coord_down": True, "extents": 4096, "quantize_bounds": None})
            p = os.path.join(OUT, "contours", str(z), str(x)); os.makedirs(p, exist_ok=True)
            with open(os.path.join(p, f"{y}.pbf"), "wb") as f: f.write(pbf)
            done[key] = len(pbf); n += 1; size += len(pbf)
        per_zoom[z] = (n, size)
        print(f"    contour z{z}: {n} tiles, {size/1e6:.1f} MB", flush=True)
    return per_zoom


def _merc_arr(xs, ys):
    xs = np.asarray(xs); ys = np.asarray(ys)
    return xs * 20037508.342789244 / 180, np.log(np.tan(np.pi / 4 + np.radians(ys) / 2)) * 6378137


# ---------------------------------------------------------------- size estimates
def sample_sizes(layer, tiles_by_z, k=12, seed=1):
    """Mean bytes per tile per zoom from a small random sample (keeps load on GSI low)."""
    url, _, _ = LAYERS[layer]
    rnd = random.Random(seed); est = {}
    for z, tiles in tiles_by_z.items():
        sample = rnd.sample(tiles, min(k, len(tiles)))
        sizes = []
        for x, y in sample:
            ext = url.rsplit(".", 1)[1]
            d = fetch(url.format(z=z, x=x, y=y), os.path.join(CACHE, layer, str(z), str(x), f"{y}.{ext}"))
            sizes.append(len(d) if d else 0)
        est[z] = sum(sizes) / len(sizes) if sizes else 0
    return est


# ---------------------------------------------------------------- main
def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--areas", help="comma-separated area ids to (re)build")
    ap.add_argument("--no-sizes", action="store_true", help="skip sampling tile sizes")
    ap.add_argument("--no-osm", action="store_true", help="skip the OpenStreetMap lifts & runs step")
    args = ap.parse_args()
    cfg = json.load(open(os.path.join(ROOT, "resorts.json")))
    only = set(args.areas.split(",")) if args.areas else None

    areas = {}
    for r in cfg["resorts"]:
        areas.setdefault(r["area"], []).append(r)

    os.makedirs(OUT, exist_ok=True)
    prev = {}
    mpath = os.path.join(OUT, "areas.json")
    if os.path.exists(mpath):
        prev = {a["id"]: a for a in json.load(open(mpath))["areas"]}

    # 1. area outlines
    outlines, cores = {}, {}
    resort_info = {}
    for aid, rs in areas.items():
        polys, cpolys = [], []
        for r in rs:
            p, nl = resort_polygon(r, ring=True)
            polys.append(p); cpolys.append(resort_polygon(r)[0])
            resort_info[r["id"]] = {"id": r["id"], "name": r["name"], "region": r["region"],
                                    "center": r["center"], "lifts_found": nl}
            print(f"  {r['name']}: {nl} lift segments from GSI", flush=True)
        outlines[aid] = unary_union(polys).simplify(0.0002)
        cores[aid] = unary_union(cpolys).simplify(0.0002)

    # 2. contours per region (one DEM mosaic per region avoids seams between areas)
    done = {}
    regions = {}
    for aid, rs in areas.items():
        regions.setdefault(rs[0]["region"], []).append(aid)
    contour_tiles_by_area = {}
    for reg, aids in regions.items():
        if only and not (set(aids) & only):
            continue
        print(f"Region {reg}: building DEM mosaic", flush=True)
        poly = unary_union([outlines[a] for a in aids])
        dem, src, origin = build_dem(poly)
        filled = max(1, int((src > 0).sum()))  # share of DEM pixels actually loaded (mosaic corners outside the areas stay empty)
        cover = {c: float((src == c).sum()) / filled for c in (1, 2, 3, 4)}
        print(f"  DEM source share: 5A {cover[1]:.0%}, 5B {cover[2]:.0%}, 5C {cover[3]:.0%}, 10B {cover[4]:.0%}")
        feats = contours_from_dem(dem, origin)
        print(f"  {len(feats)} contour lines", flush=True)
        write_contour_tiles(feats, poly, done)
        for a in aids:
            contour_tiles_by_area[a] = {"dem_source_share": {"DEM5A": round(cover[1], 3), "DEM5B": round(cover[2], 3),
                                                             "DEM5C": round(cover[3], 3), "DEM10B": round(cover[4], 3)}}

    # 3. manifests
    out_areas = []
    for aid, rs in areas.items():
        poly = outlines[aid]
        a = {"id": aid, "name": rs[0].get("area_name", aid), "region": rs[0]["region"],
             "resorts": [resort_info[r["id"]] for r in rs],
             "bbox": [round(v, 5) for v in poly.bounds],
             "outline": json.loads(json.dumps(mapping(poly))),
             "core": json.loads(json.dumps(mapping(cores[aid]))),
             "layers": {}, "counts": {}, "bytes_est": {}}
        for name, (url, z0, z1) in LAYERS.items():
            tiles_by_z = {z: tiles_for_polygon(cores[aid] if z > RING_MAXZ.get(name, 99) else poly, z) for z in range(z0, z1 + 1)}
            a["layers"][name] = {"url": url, "runs": [r_ for z, t in tiles_by_z.items() for r_ in runs(t, z)]}
            a["counts"][name] = sum(len(t) for t in tiles_by_z.values())
            if not args.no_sizes and (not only or aid in only):
                est = sample_sizes(name, tiles_by_z)
                a["bytes_est"][name] = int(sum(est[z] * len(t) for z, t in tiles_by_z.items()))
            elif aid in prev:
                a["bytes_est"][name] = prev[aid]["bytes_est"].get(name, 0)
        ctiles = []
        for z in range(CONTOUR_MINZ, CONTOUR_MAXZ + 1):
            for x, y in tiles_for_polygon(poly, z):
                pth = os.path.join(OUT, "contours", str(z), str(x), f"{y}.pbf")
                if os.path.exists(pth): ctiles.append((z, x, y, os.path.getsize(pth)))
        a["layers"]["contours"] = {"url": "data/contours/{z}/{x}/{y}.pbf",
                                   "runs": [r_ for z in range(CONTOUR_MINZ, CONTOUR_MAXZ + 1)
                                            for r_ in runs([(x, y) for zz, x, y, _ in ctiles if zz == z], z)]}
        a["counts"]["contours"] = len(ctiles)
        a["bytes_est"]["contours"] = sum(s for *_, s in ctiles)
        a["count_total"] = sum(a["counts"].values())
        a["bytes_total_est"] = sum(a["bytes_est"].values())
        if args.no_osm and aid in prev:   # keep the OSM lifts & runs already built (e.g. by the GitHub workflow)
            p_ = prev[aid]
            if p_.get("files"): a["files"] = p_["files"]
            if "osm" in p_.get("counts", {}): a["counts"]["osm"] = p_["counts"]["osm"]; a["bytes_est"]["osm"] = p_["bytes_est"].get("osm", 0)
            po = {r["id"]: r.get("osm") for r in p_.get("resorts", [])}
            for r in a["resorts"]:
                if po.get(r["id"]): r["osm"] = po[r["id"]]
            a["count_total"] = sum(a["counts"].values()); a["bytes_total_est"] = sum(a["bytes_est"].values())
        if aid in contour_tiles_by_area: a.update(contour_tiles_by_area[aid])
        elif aid in prev and "dem_source_share" in prev[aid]: a["dem_source_share"] = prev[aid]["dem_source_share"]
        out_areas.append(a)

    manifest = {"generated": time.strftime("%Y-%m-%d"), "contour_interval_m": INTERVAL, "index_interval_m": INDEX,
                "areas": out_areas}
    json.dump(manifest, open(mpath, "w"), separators=(",", ":"))
    gj = {"type": "FeatureCollection", "features": [
        {"type": "Feature", "properties": {"id": a["id"], "name": a["name"]}, "geometry": a["outline"]} for a in out_areas]}
    json.dump(gj, open(os.path.join(OUT, "resorts.geojson"), "w"), separators=(",", ":"))

    # OpenStreetMap lifts & runs (adds data/osm/<area>.geojson to each area's bundle)
    if not args.no_osm:
        import osm
        osm.main()
        out_areas = json.load(open(mpath))["areas"]

    # stamp the service worker so phones pick up the new shell and manifest
    swp = os.path.join(ROOT, "app", "sw.js"); sw = open(swp).read()
    import re
    sw = re.sub(r"const VERSION = 'shell-[^']*';", f"const VERSION = 'shell-{time.strftime('%Y%m%d%H%M%S')}';", sw)
    open(swp, "w").write(sw)

    # 4. report
    lines = ["| Area | Resorts | Files | Est. MB | Photo z10-18 (z17 in ring) | Hillshade z10-16 | Relief z10-15 | Contours z12-15 | DEM | OSM lifts & runs |",
             "|---|---|---:|---:|---:|---:|---:|---:|---:|---:|"]
    T = B = 0
    for a in out_areas:
        mb = lambda k: f"{a['counts'][k]:,} / {a['bytes_est'].get(k, 0)/1e6:.0f} MB"
        dem_c = a["counts"]["dem5a"] + a["counts"]["dem"]; dem_b = a["bytes_est"].get("dem5a", 0) + a["bytes_est"].get("dem", 0)
        lines.append(f"| {a['name']} | {', '.join(r['name'] for r in a['resorts'])} | {a['count_total']:,} | "
                     f"{a['bytes_total_est']/1e6:.0f} | {mb('photo')} | {mb('hillshade')} | {mb('relief')} | {mb('contours')} | "
                     f"{dem_c:,} / {dem_b/1e6:.0f} MB | {a['bytes_est'].get('osm', 0)/1e3:.0f} kB |")
        T += a["count_total"]; B += a["bytes_total_est"]
    lines.append(f"| **Total** | | **{T:,}** | **{B/1e6:.0f}** | | | | | | |")
    open(os.path.join(ROOT, "build", "report.md"), "w").write("\n".join(lines) + "\n")
    print("\n".join(lines))


if __name__ == "__main__":
    main()
