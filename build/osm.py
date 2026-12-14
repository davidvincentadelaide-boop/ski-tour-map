#!/usr/bin/env python3
"""OpenStreetMap lifts & runs, extracted once at build time.

Source: a Geofabrik regional extract (default: Chubu, Japan), downloaded once to build/cache/ and
read with pyosmium. (The Overpass API path is kept as --overpass; overpass-api.de refused
connections from the original build environment.)

For each download area in app/data/areas.json: aerialway ways and piste:type=downhill
ways/relations inside the area's bounding box, clipped to the area outline,
written to app/data/osm/<area>.geojson and added to that area's offline bundle (manifest 'files').
Also ski-area polygons (landuse=winter_sports, closed ways and multipolygon relations), drawn as an
optional "approximate ski area" outline. Counts lifts and runs per resort, flags thin coverage, and checks
how well each ski-area outline fits the lifts and runs. Writes build/osm-report.md.

Data (c) OpenStreetMap contributors, available under the Open Database License (ODbL 1.0).
Usage: python3 build/osm.py [--refresh] [--overpass]
"""
import json, os, sys, time, urllib.parse, urllib.request
from shapely.geometry import shape, LineString, Polygon, MultiLineString, box, mapping
from shapely.ops import linemerge, unary_union, transform
import math

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
CACHE = os.path.join(ROOT, "build", "cache", "overpass")
OUT = os.path.join(ROOT, "app", "data", "osm")
ENDPOINT = "https://overpass-api.de/api/interpreter"
UA = {"User-Agent": "ski-tour-map-build/1.0 (personal offline map; one query per area)"}
GEOFABRIK = "https://download.geofabrik.de/asia/japan/chubu-latest.osm.pbf"
LICENCE = "Data (c) OpenStreetMap contributors, ODbL 1.0. https://www.openstreetmap.org/copyright"

DIFF = {"novice": "easy", "easy": "easy", "intermediate": "intermediate",
        "advanced": "advanced", "expert": "advanced", "freeride": "advanced", "extreme": "advanced"}
SKIP_AERIALWAY = {"pylon", "station", "goods", "zip_line"}


def overpass(area, refresh=False):
    os.makedirs(CACHE, exist_ok=True)
    path = os.path.join(CACHE, area["id"] + ".json")
    if os.path.exists(path) and not refresh:
        return json.load(open(path))
    w, s, e, n = area["bbox"]
    bb = f"{s},{w},{n},{e}"
    q = f"""[out:json][timeout:180];
(
  way["aerialway"]({bb});
  way["piste:type"="downhill"]({bb});
  way["piste:type"="connection"]({bb});
  relation["piste:type"="downhill"]({bb});
);
out tags geom;"""
    data = urllib.parse.urlencode({"data": q}).encode()
    last = None
    for attempt in range(5):
        try:
            with urllib.request.urlopen(urllib.request.Request(ENDPOINT, data=data, headers=UA), timeout=240) as r:
                js = json.load(r)
            json.dump(js, open(path, "w"))
            time.sleep(5)
            return js
        except Exception as ex:  # 429/504 = Overpass load shedding: back off
            last = ex; time.sleep(20 * (attempt + 1))
    raise RuntimeError(f"Overpass failed for {area['id']}: {last}")


def geofabrik_elements(bboxes, refresh=False):
    """Overpass-style elements (ways/relations with geometry) for all bboxes, from the Geofabrik extract."""
    import osmium
    os.makedirs(CACHE, exist_ok=True)
    pbf = os.path.join(os.path.dirname(CACHE), "chubu-latest.osm.pbf")
    if refresh or not os.path.exists(pbf):
        print("Downloading", GEOFABRIK, flush=True)
        tmp = pbf + ".part"
        with urllib.request.urlopen(urllib.request.Request(GEOFABRIK, headers=UA), timeout=600) as r, open(tmp, "wb") as f:
            while True:
                b = r.read(1 << 20)
                if not b: break
                f.write(b)
        os.replace(tmp, pbf)
    inside = lambda lon, lat: any(w <= lon <= e and s <= lat <= n for w, s, e, n in bboxes)

    class Rels(osmium.SimpleHandler):
        def __init__(self): super().__init__(); self.rels = []; self.member_ways = set()
        def relation(self, r):
            if r.tags.get("piste:type") != "downhill": return
            ws = [m.ref for m in r.members if m.type == "w"]
            self.rels.append({"type": "relation", "id": r.id, "tags": dict(r.tags), "ways": ws})
            self.member_ways.update(ws)

    class Ways(osmium.SimpleHandler):
        def __init__(self, need): super().__init__(); self.need = need; self.out = []; self.geom = {}
        def way(self, w):
            tagged = "aerialway" in w.tags or w.tags.get("piste:type") in ("downhill", "connection")
            if not tagged and w.id not in self.need: return
            try: g = [{"lon": n.location.lon, "lat": n.location.lat} for n in w.nodes]
            except osmium.InvalidLocationError: return
            if not any(inside(p["lon"], p["lat"]) for p in g): return
            if w.id in self.need: self.geom[w.id] = g
            if tagged: self.out.append({"type": "way", "id": w.id, "tags": dict(w.tags), "geometry": g})

    class Areas(osmium.SimpleHandler):
        # landuse=winter_sports as closed ways or multipolygon relations, assembled by osmium
        def __init__(self): super().__init__(); self.out = []; self.wkb = osmium.geom.WKBFactory()
        def area(self, a):
            if a.tags.get("landuse") != "winter_sports": return
            try: g = wkb.loads(self.wkb.create_multipolygon(a), hex=True)
            except Exception: return
            w, s, e, n = g.bounds
            if not any(w < E and e > W and s < N and n > S for W, S, E, N in bboxes): return
            src = f"way/{a.orig_id()}" if a.from_way() else f"relation/{a.orig_id()}"
            self.out.append({"type": "ski_area", "id": src, "tags": dict(a.tags), "geom": g})
    import osmium.geom
    from shapely import wkb
    ah = Areas(); ah.apply_file(pbf, locations=True, idx="flex_mem")
    rh = Rels(); rh.apply_file(pbf)
    wh = Ways(rh.member_ways); wh.apply_file(pbf, locations=True, idx="flex_mem")
    els = list(wh.out) + ah.out
    for r in rh.rels:
        mem = [{"type": "way", "geometry": wh.geom[i]} for i in r["ways"] if i in wh.geom]
        if mem: els.append({"type": "relation", "id": r["id"], "tags": r["tags"], "members": mem})
    stamp = time.strftime("%Y-%m-%d", time.gmtime(os.path.getmtime(pbf)))
    return els, stamp


def name_of(t):
    return t.get("piste:name:en") or t.get("name:en") or t.get("piste:name") or t.get("name") or ""


def features(js, outline):
    feats = []
    for el in js.get("elements", []):
        t = el.get("tags", {})
        if el["type"] == "ski_area":
            g = el["geom"]
            if not g.intersects(outline): continue
            g = g.intersection(outline)
            if g.is_empty: continue
            feats.append({"type": "Feature", "properties": {"kind": "ski_area", "name": name_of(t), "osm_id": el["id"]}, "geometry": mapping(g)})
            continue
        if el["type"] == "way":
            geoms = [[(p["lon"], p["lat"]) for p in el.get("geometry", [])]]
        else:  # piste route relation: use member way geometries
            geoms = [[(p["lon"], p["lat"]) for p in m.get("geometry", [])] for m in el.get("members", []) if m.get("type") == "way"]
        geoms = [g for g in geoms if len(g) >= 2]
        if not geoms: continue
        if "aerialway" in t and el["type"] == "way":
            if t["aerialway"] in SKIP_AERIALWAY: continue
            g = LineString(geoms[0]); kind = "lift"
            props = {"kind": "lift", "type": t["aerialway"], "name": name_of(t)}
        elif t.get("piste:type") == "downhill":
            closed = el["type"] == "way" and geoms[0][0] == geoms[0][-1] and len(geoms[0]) >= 4
            is_area = closed and (t.get("area") == "yes" or "landuse" in t)
            g = Polygon(geoms[0]) if is_area else (LineString(geoms[0]) if len(geoms) == 1 else MultiLineString(geoms))
            if not g.is_valid: g = g.buffer(0)
            props = {"kind": "run_area" if is_area else "run", "difficulty": DIFF.get(t.get("piste:difficulty", ""), "unknown"),
                     "osm_difficulty": t.get("piste:difficulty", ""), "name": name_of(t), "grooming": t.get("piste:grooming", "")}
        elif t.get("piste:type") == "connection" and el["type"] == "way":
            # ski roads / cat tracks linking runs and lifts: drawn dashed in the app
            g = LineString(geoms[0])
            props = {"kind": "connection", "name": name_of(t)}
        else:
            continue
        if not g.intersects(outline): continue
        g = g.intersection(outline)
        if g.is_empty: continue
        props["osm_id"] = f"{el['type']}/{el['id']}"
        feats.append({"type": "Feature", "properties": props, "geometry": mapping(g)})
    return feats


def resort_stats(r, feats, gsi_lines):
    s_, w, n_, e = r["lift_bbox"]
    zone = box(w, s_, e, n_)
    lifts = [f for f in feats if f["properties"]["kind"] == "lift" and shape(f["geometry"]).intersects(zone)]
    runs = [f for f in feats if f["properties"]["kind"] in ("run", "run_area") and shape(f["geometry"]).intersects(zone)]
    by = {k: 0 for k in ("easy", "intermediate", "advanced", "unknown")}
    for f in runs: by[f["properties"]["difficulty"]] += 1
    named = sum(1 for f in runs if f["properties"]["name"])
    # GSI ropeway lines in the same box, merged across tile splits: a rough independent lift count.
    gsi = linemerge(unary_union([LineString(l) for l in gsi_lines])) if gsi_lines else None
    gsi_n = 0 if gsi is None else (len(gsi.geoms) if hasattr(gsi, "geoms") else 1)
    reasons = []
    if gsi_n and len(lifts) < 0.6 * gsi_n: reasons.append(f"OSM has {len(lifts)} lifts vs ~{gsi_n} lift lines on the GSI map")
    if len(runs) < max(3, len(lifts)): reasons.append(f"only {len(runs)} runs for {len(lifts)} lifts")
    if runs and by["unknown"] / len(runs) > 0.3: reasons.append(f"{by['unknown']} of {len(runs)} runs have no difficulty")
    if runs and named / len(runs) < 0.5: reasons.append(f"only {named} of {len(runs)} runs are named")
    return {"lifts": len(lifts), "runs": len(runs), "runs_by_difficulty": by, "named_runs": named,
            "gsi_lift_lines": gsi_n, "thin": bool(reasons), "thin_reasons": reasons}


def _metres(g, lat0):
    k = 111320.0
    return transform(lambda x, y, z=None: (x * k * math.cos(math.radians(lat0)), y * 110574.0), g)


# Words that pick each resort's own landuse=winter_sports polygon out of its neighbours' (checked against the OSM names).
OUTLINE_KEY = {"Hakuba Cortina": "Cortina", "Hakuba Norikura": "Norikura", "Tsugaike": "Tsugaike", "Happo One": "Happo",
               "Hakuba 47": "47", "Goryu": "Goryu", "Madarao": "Madarao Kogen", "Tangram": "Tangram", "Seki Onsen": "Seki",
               "Akakura Kanko": "Akakura Kanko", "Ikenotaira": "Ikenotaira", "Suginohara": "Suginohara", "Lotte Arai": "ARAI",
               "Hakuba Iwatake": "Iwatake", "Akakura Onsen": "Akakura Onsen"}


def ski_area_fit(r, feats, skiareas):
    """How well the OSM ski-area outline(s) fit this resort's OSM lifts and runs."""
    s_, w, n_, e = r["lift_bbox"]
    zone = box(w, s_, e, n_); lat0 = (s_ + n_) / 2
    near = [el for el in skiareas if el["geom"].intersects(zone)]
    if not near: return {"found": False, "flag": "MISSING: no landuse=winter_sports outline in OSM"}
    # The resort's own outline, matched by name (neighbouring resorts share lift boxes); else everything nearby.
    key = OUTLINE_KEY.get(r["name"], r["name"])
    own = [el for el in near if key.lower() in el["tags"].get("name", "").lower() or key.lower() in el["tags"].get("name:en", "").lower()]
    matched = bool(own); own = own or near
    polys = [el["geom"] for el in own]
    U = _metres(unary_union(polys), lat0)
    ALL = _metres(unary_union([el["geom"] for el in near]), lat0)
    lifts = [_metres(shape(f["geometry"]), lat0) for f in feats if f["properties"]["kind"] == "lift" and shape(f["geometry"]).intersects(zone)]
    runs = [_metres(shape(f["geometry"]), lat0) for f in feats if f["properties"]["kind"] in ("run", "run_area") and shape(f["geometry"]).intersects(zone)]
    Ub = ALL.buffer(30)   # lifts/runs inside any ski-area outline (30 m tolerance for lines drawn along the edge)
    share = lambda gs: (sum(g.intersection(Ub).length if g.geom_type != "Polygon" else g.intersection(Ub).area for g in gs) /
                        max(1e-9, sum(g.length if g.geom_type != "Polygon" else g.area for g in gs))) if gs else None
    lin, rin = share(lifts), share(runs)
    hull = unary_union(lifts + runs).convex_hull.buffer(150) if (lifts or runs) else None
    extra = (U.difference(hull).area / U.area) if hull is not None and U.area else None
    flags = []
    if lin is not None and lin < 0.9: flags.append(f"{round((1 - lin) * 100)}% of lift length outside")
    if rin is not None and rin < 0.85: flags.append(f"{round((1 - rin) * 100)}% of run length outside")
    if extra is not None and extra > 0.25: flags.append(f"{round(extra * 100)}% of the outline is away from any lift or run (base area, car parks or neighbouring resort?)")
    if not matched: flags.append("no outline named for this resort")
    return {"found": True, "name": " + ".join(el["tags"].get("name", "?") for el in own) if matched else "", "polygons": len(polys), "area_km2": round(U.area / 1e6, 2), "lifts_inside": None if lin is None else round(lin, 2),
            "runs_inside": None if rin is None else round(rin, 2), "outline_away_from_lifts_runs": None if extra is None else round(extra, 2),
            "flag": "ROUGH: " + "; ".join(flags) if flags else "good fit"}


def main(refresh=False, use_overpass=False):
    sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
    from build import lifts_in_bbox
    cfg = {r["id"]: r for r in json.load(open(os.path.join(ROOT, "resorts.json")))["resorts"]}
    mpath = os.path.join(ROOT, "app", "data", "areas.json")
    man = json.load(open(mpath))
    os.makedirs(OUT, exist_ok=True)
    if not use_overpass:
        allels, stamp = geofabrik_elements([a["bbox"] for a in man["areas"]], refresh)
        source = f"Geofabrik extract {GEOFABRIK} (file date {stamp})"
    else:
        source = "Overpass API " + ENDPOINT
    print("OSM source:", source, flush=True)
    rows = ["| Resort | Area | OSM lifts | OSM runs | Easy / Int. / Adv. / Unknown | Named runs | GSI lift lines | Coverage |",
            "|---|---|---:|---:|---|---:|---:|---|"]
    fitrows = ["| Resort | Outline | Polygons | km² | Lift length inside | Run length inside | Outline away from lifts/runs | Fit |",
               "|---|---|---:|---:|---:|---:|---:|---|"]
    for a in man["areas"]:
        outline = shape(a["outline"])
        js = overpass(a, refresh) if use_overpass else {"elements": allels}
        feats = features(js, outline)
        fc = {"type": "FeatureCollection", "license": LICENCE, "source": source, "features": feats}
        fn = f"data/osm/{a['id']}.geojson"
        json.dump(fc, open(os.path.join(ROOT, "app", fn), "w"), separators=(",", ":"))
        size = os.path.getsize(os.path.join(ROOT, "app", fn))
        a["files"] = [f for f in a.get("files", []) if not f.startswith("data/osm/")] + [fn]
        a["counts"]["osm"] = 1; a["bytes_est"]["osm"] = size
        a["count_total"] = sum(a["counts"].values()); a["bytes_total_est"] = sum(a["bytes_est"].values())
        print(f"{a['name']}: {len(feats)} OSM features, {size/1e3:.0f} kB", flush=True)
        for r in a["resorts"]:
            st = resort_stats(cfg[r["id"]], feats, lifts_in_bbox(cfg[r["id"]]["lift_bbox"]))
            r["osm"] = st
            b = st["runs_by_difficulty"]
            fit = ski_area_fit(cfg[r["id"]], feats, [el for el in allels if el["type"] == "ski_area"]) if not use_overpass else {"found": False, "flag": "not built (Overpass path)"}
            st["ski_area"] = fit
            fitrows.append(f"| {r['name']} | {fit.get('name') or ('yes' if fit['found'] else 'no')} | {fit.get('polygons', '')} | {fit.get('area_km2', '')} | "
                           f"{'' if fit.get('lifts_inside') is None else round(fit['lifts_inside'] * 100)}{'%' if fit.get('lifts_inside') is not None else ''} | "
                           f"{'' if fit.get('runs_inside') is None else round(fit['runs_inside'] * 100)}{'%' if fit.get('runs_inside') is not None else ''} | "
                           f"{'' if fit.get('outline_away_from_lifts_runs') is None else round(fit['outline_away_from_lifts_runs'] * 100)}{'%' if fit.get('outline_away_from_lifts_runs') is not None else ''} | {fit['flag']} |")
            rows.append(f"| {r['name']} | {a['name']} | {st['lifts']} | {st['runs']} | {b['easy']} / {b['intermediate']} / {b['advanced']} / {b['unknown']} | "
                        f"{st['named_runs']} | {st['gsi_lift_lines']} | {'THIN: ' + '; '.join(st['thin_reasons']) if st['thin'] else 'ok'} |")
    json.dump(man, open(mpath, "w"), separators=(",", ":"))
    open(os.path.join(ROOT, "build", "osm-report.md"), "w").write(f"Source: {source}\n\n" + "\n".join(rows) + "\n\n"
        "## Ski area outlines (landuse=winter_sports)\n\nApproximate ski area from OpenStreetMap, not the patrolled boundary. "
        "Outline = the resort's own polygon, matched by name. Inside = within 30 m of any ski-area outline. 'Away from lifts/runs' = share of the resort's own outline more than 150 m from the hull of the lifts and runs in its lift box.\n\n"
        + "\n".join(fitrows) + "\n")
    print("\n".join(rows))


if __name__ == "__main__":
    main(refresh="--refresh" in sys.argv, use_overpass="--overpass" in sys.argv)
