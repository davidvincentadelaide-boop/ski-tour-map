#!/usr/bin/env python3
"""Place the powder-guide notes (build/guide-points.json) on the map.

Each point is anchored to a named OpenStreetMap lift or run already extracted to
app/data/osm/*.geojson (or to fixed coordinates, e.g. a GSI summit label). Lift
tops and bottoms are told apart by the GSI DEM, not by OSM drawing direction.
Writes app/data/guide.json and prints which points fall outside the download areas.

    python3 build/guide.py
"""
import glob, json, math, os, sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import build as B  # noqa: E402
from shapely.geometry import Point, shape  # noqa: E402

SRC = os.path.join(B.ROOT, "build", "guide-points.json")
ZONES = os.path.join(B.ROOT, "build", "guide-zones.geojson")   # outlined zones (polygons), added as they are
DST = os.path.join(B.OUT, "guide.json")


def elevation(lon, lat):
    for name, z in (("dem5a_png", 15), ("dem_png", 14)):
        xf, yf = B.lonlat_to_tilef(lon, lat, z)
        x, y = int(xf), int(yf)
        h = B.dem_tile(name, z, x, y)
        if h is None: continue
        v = h[min(255, int((yf - y) * 256)), min(255, int((xf - x) * 256))]
        if not math.isnan(v): return float(v)
    return None


def osm_index():
    idx = {}
    for f in glob.glob(os.path.join(B.OUT, "osm", "*.geojson")):
        for ft in json.load(open(f))["features"]:
            n = ft["properties"].get("name")
            if n: idx.setdefault(n, []).append(ft)
    return idx


def place(anchor, idx):
    if "lat" in anchor: return anchor["lon"], anchor["lat"], "fixed coordinates"
    fts = idx.get(anchor["osm"])
    if not fts: raise SystemExit(f"OSM feature not found: {anchor['osm']}")
    # prefer a line (lift/run) over an area for mid/top/bottom; an area for centroid
    want_area = anchor["at"] == "centroid"
    fts = sorted(fts, key=lambda f: (f["geometry"]["type"] in ("Polygon", "MultiPolygon")) != want_area)
    g = shape(fts[0]["geometry"])
    if anchor["at"] == "centroid":
        p = g.representative_point()
    elif anchor["at"] == "mid":
        line = g if g.geom_type == "LineString" else (g.exterior if g.geom_type == "Polygon" else max(g.geoms, key=lambda x: x.length))
        p = line.interpolate(0.5, normalized=True) if g.geom_type != "Polygon" else g.representative_point()
    else:
        line = g if g.geom_type == "LineString" else max(g.geoms, key=lambda x: x.length)
        a, b = line.coords[0], line.coords[-1]
        ea, eb = elevation(*a), elevation(*b)
        hi, lo = (a, b) if (ea or 0) >= (eb or 0) else (b, a)
        p = Point(hi if anchor["at"] == "top" else lo)
    return round(p.x, 6), round(p.y, 6), f"OSM: {anchor['osm']} ({anchor['at']})"


def main():
    cfg = json.load(open(SRC))
    idx = osm_index()
    areas = {f["properties"]["id"]: shape(f["geometry"])
             for f in json.load(open(os.path.join(B.OUT, "resorts.geojson")))["features"]
             if f["geometry"]["type"] in ("Polygon", "MultiPolygon")}
    feats, outside = [], []
    for p in cfg["points"]:
        lon, lat, how = place(p["anchor"], idx)
        ele = elevation(lon, lat)
        inside = [a for a, poly in areas.items() if poly.contains(Point(lon, lat))]
        if not inside: outside.append(p["id"])
        feats.append({"type": "Feature", "geometry": {"type": "Point", "coordinates": [lon, lat]},
                      "properties": {"id": p["id"], "resort": p["resort"], "kind": p["kind"], "name": p["name"],
                                     "note": p["note"], "anchor": how, "ele": None if ele is None else round(ele),
                                     "area": inside[0] if inside else None}})
        print(f"{p['id']:22} {lat:.5f},{lon:.5f} {'' if ele is None else round(ele)} m  {inside or 'OUTSIDE'}  <- {how}")
    # Outlined zones: low / low-medium confidence = read off trail maps (drawn dashed, "(estimate)"); else traced from OSM.
    nz = 0
    if os.path.exists(ZONES):
        for z in json.load(open(ZONES))["features"]:
            q = z["properties"]; g = shape(z["geometry"]); c = g.representative_point()
            est = q.get("confidence", "low") in ("low", "low-medium")
            inside = [a for a, poly in areas.items() if poly.contains(g)]
            if not inside: outside.append(q["id"])
            feats.append({"type": "Feature", "geometry": z["geometry"],
                          "properties": {"id": q["id"], "resort": q["resort"], "kind": q["kind"], "name": q["name"], "note": q["note"],
                                         "estimate": est, "confidence": q.get("confidence"),
                                         "anchor": "an outline read off the resort trail map, may be 100 to 300 m off" if est else "an outline traced from OpenStreetMap runs",
                                         "ele": None, "area": q.get("area") if q.get("area") in inside else (inside[0] if inside else None)}})
            nz += 1
            print(f"{q['id']:22} zone {c.y:.5f},{c.x:.5f}  {q.get('confidence')}  {inside or 'OUTSIDE'}")
    json.dump({"type": "FeatureCollection", "source": cfg["source"], "note": cfg["note"],
               "not_placed": cfg["not_placed"], "features": feats},
              open(DST, "w"), ensure_ascii=False, indent=1)
    print(f"\n{len(feats) - nz} points and {nz} zones -> {os.path.relpath(DST, B.ROOT)}; outside every download area: {outside or 'none'}")


if __name__ == "__main__":
    main()
