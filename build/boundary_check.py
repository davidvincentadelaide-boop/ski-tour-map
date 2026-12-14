#!/usr/bin/env python3
"""Cross-check the OSM ski-area outlines (landuse=winter_sports) against an independent source:
GSI lift and ropeway lines (experimental_bvmap railway layer, rtCode 40206*).

OSM lifts are drawn by the same volunteers as the outlines, so checking an outline against OSM lifts
alone is circular. GSI lift lines come from the government base map. A GSI lift that runs outside a
resort's outline means the outline is missing lift-served terrain (or the GSI line is out of date).

GSI publishes no ski-area polygons (only name labels), so it can test coverage, not the edge itself.

Usage: python3 build/boundary_check.py   (writes build/boundary-report.md)
"""
import glob, json, math, os, sys
from shapely.geometry import LineString, shape
from shapely.ops import unary_union, transform

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import build as B
from osm import OUTLINE_KEY

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))


def metres(g, lat0):  # noqa
    k = math.cos(math.radians(lat0))
    return transform(lambda x, y, z=None: (x * 111320 * k, y * 110540), g)


def main():
    cfg = json.load(open(os.path.join(ROOT, "resorts.json")))["resorts"]
    areas = []
    for f in glob.glob(os.path.join(ROOT, "app", "data", "osm", "*.geojson")):
        for x in json.load(open(f))["features"]:
            if x["properties"]["kind"] == "ski_area":
                areas.append((x["properties"].get("name") or "", x["properties"].get("osm_id"), shape(x["geometry"])))
    rows = ["| Resort | OSM outline | GSI lift km | GSI lift length inside outline | Outline north/south vs GSI lifts | Note |",
            "|---|---|---:|---:|---|---|"]
    for r in cfg:
        s_, w, n_, e = r["lift_bbox"]; lat0 = (s_ + n_) / 2
        key = OUTLINE_KEY.get(r["name"], r["name"]).lower()
        own = [a for a in areas if key in a[0].lower()]
        lifts = [LineString(l) for l in B.lifts_in_bbox(r["lift_bbox"]) if len(l) > 1]
        # Keep only lifts nearer this resort's own outline than any other outline (neighbours share lift boxes).
        others = unary_union([a[2] for a in areas if a not in own]) if len(areas) > len(own) else None
        if not own:
            rows.append(f"| {r['name']} | none | | | | no outline in OSM |"); continue
        U = unary_union([a[2] for a in own])
        mine = [l for l in lifts if others is None or l.distance(U) <= l.distance(others)]
        Um = metres(U, lat0).buffer(30)
        L = [metres(l, lat0) for l in mine]
        tot = sum(l.length for l in L); ins = sum(l.intersection(Um).length for l in L)
        out = [l for l, lm in zip(mine, L) if lm.length > 50 and lm.intersection(Um).length / lm.length < 0.5]
        lb = unary_union(mine).bounds if mine else None
        ext = ""
        if lb:
            ub = U.bounds
            dn = (lb[3] - ub[3]) * 110540; ds = (ub[1] - lb[1]) * 110540
            parts = []
            if dn > 100: parts.append(f"lifts reach {dn:.0f} m further north")
            if ds > 100: parts.append(f"lifts reach {ds:.0f} m further south")
            ext = "; ".join(parts) or "matches"
        note = f"{len(out)} GSI lift line(s) mostly outside" if out else ""
        if out:
            c = unary_union(out).centroid
            note += f" (around {c.y:.4f}, {c.x:.4f})"
        rows.append(f"| {r['name']} | {', '.join(a[0] + ' (' + str(a[1]) + ')' for a in own)} | {tot/1000:.1f} | "
                    f"{ins / tot:.0%} | {ext} | {note} |" if tot else f"| {r['name']} | {own[0][0]} | 0 | | | no GSI lifts |")
    txt = ("# Ski-area outline check against GSI lift lines\n\n"
           "Independent check: share of each resort's GSI lift and ropeway length (government base map) that lies "
           "inside its OSM `landuse=winter_sports` outline, with 30 m tolerance. GSI publishes no ski-area polygons, "
           "only name labels, so this tests whether lift-served terrain is covered, not where the edge is. "
           "Where GSI and OSM disagree, either can be out of date.\n\n" + "\n".join(rows) + "\n")
    open(os.path.join(ROOT, "build", "boundary-report.md"), "w").write(txt)
    print(txt)


if __name__ == "__main__":
    main()
