# Japan Ski Maps: Hakuba & Myoko (offline)

An installable web app for following ski-touring lines on an iPhone with **no mobile data**.
Aerial photos, shaded terrain and **vector contour lines (10 m, bold 50 m index lines with
elevation labels)** stay sharp at every zoom. It also has a live GPS dot, GPX import and line
drawing. Install it from Safari to the Home Screen. No App Store and no Mac needed.

> **This is a map, not a safety tool.** It shows no avalanche ratings, snowpack, hazard or route
> advice, and nothing on it means a slope is safe. The app says this on its first screen.

## What's in the repo

| Path | What it is |
|---|---|
| `resorts.json` | The resort list. **Adding a resort = adding one entry.** |
| `build/build.py` | Build script: area outlines, contour vector tiles, per-area download manifests, size report |
| `build/bump-version.sh` | Sets one build number in `sw.js`, the `?v=` on `style.css` and `app.js`, and the self-repair check. Run before committing app changes |
| `build/osm.py` | OpenStreetMap lifts & runs extract (called by `build.py`, or run on its own) |
| `build/report.md`, `build/osm-report.md` | Generated tile counts, sizes and lift/run coverage |
| `app/` | The web app (static files, which is what gets hosted) |
| `app/data/contours/` | Generated contour vector tiles (z12 to z15, drawn as vectors to z20) |
| `app/data/areas.json` | Generated download manifest (tile lists per area and layer) |
| `test/offline-test.js` | Headless-browser test: download, go offline, check every layer, GPS and storage |
| `test/migrate-test.js` | Move from an old tile store to the current one: old maps keep working, repack reuses them |
| `.github/workflows/pages.yml` | Publishes `app/` to GitHub Pages on every push |

## Map layers

| Layer | Source | Max zoom stored | Drawn to |
|---|---|---|---|
| **Satellite** | GSI `seamlessphoto` aerial photo | 18 (source max) | 20 (overzoomed) |
| **Terrain** | Pale topo: GSI `hillshademap` (to 16) in grey, darkest shading lifted to mid-grey, on an off-white base, + brown contours (darker, thicker every 50 m). The `relief` colour tint (to 15) is still downloaded but no longer shown | 16 / 15 (source max) | 20 |
| **Blend** | Satellite + contours (near-white with a thin dark edge), opacity slider (default 85%) | 18 | 20 |
| Contours | Built here from GSI DEM5A (5 m laser), with DEM5B, DEM5C and DEM10B filling any gaps | vector z15 | 20, always sharp |
| Lifts & runs (toggle, on any layer) | OpenStreetMap, Geofabrik Chubu extract (ODbL), processed at build time | vector | 20 |
| Altitude readout | GPS altitude, plus map elevation from the stored GSI DEM tile under the GPS dot | n/a | n/a |

**Why there is no "standard map" layer:** GSI's standard map (`std`) is a *basic survey result*
under Japan's Survey Act. GSI exempts it from an application only when apps load it live, and
offline storage isn't clearly covered (terms quoted below). Hillshade, relief, aerial photos and
elevation tiles are in GSI's attribution-only category, so the app uses those.

## Data sources and their terms (quoted)

### GSI tiles (地理院タイル): aerial photo, hillshade, relief, elevation (DEM), vector tiles
Source list and terms: <https://maps.gsi.go.jp/development/ichiran.html>

The tiles this app stores are in category **2. 基本測量成果以外で出典の記載のみで利用可能なもの**
("other than basic survey results, usable with attribution only"). Seamless photo
(写真 / seamlessphoto), 色別標高図 (relief), 陰影起伏図 (hillshademap) and 標高タイル (DEM) are all
listed under it:

> 「基本測量成果以外で出典の記載のみで利用可能なものは、出典を記載いただくことで、申請なくご利用いただけます。出典は「国土地理院」または「地理院タイル」等と記載してください。」
> ("Items other than basic survey results that are usable with attribution only may be used without an application, by stating the source. State the source as 'GSI' (国土地理院), 'GSI Tiles' (地理院タイル) or similar.")

For comparison, the standard map is in category **1. 基本測量成果**:

> 「基本測量成果となっているタイルを利用する際には、測量法に基づく申請が必要な場合があります。」 … 「地理院タイルをウェブサイトやソフトウェア、アプリケーション上でリアルタイムに読み込んで利用する場合、地理院タイルは出典の明示のみで申請不要でご利用いただけます。」
> ("Using tiles that are basic survey results may require an application under the Survey Act." … "When GSI tiles are loaded in real time on a website, software or application, they may be used without an application, with attribution only.")

GSI Content Terms of Use (国土地理院コンテンツ利用規約, revised 20 Nov 2025),
<https://www.gsi.go.jp/kikakuchousei/kikakuchousei40182.html>:

> 「本サイトのコンテンツには特段の記載が無い限り 公共データ利用規約（第1.0 版） （PDL1.0）が適用されています。」
> ("Unless otherwise stated, the Public Data License (version 1.0) (PDL1.0) applies to this site's content.")

and, because the contours are processed data:

> 「コンテンツを編集・加工等して利用する場合は、上記出典とは別に、編集・加工等を行ったことを記載してください。」 (example given) 「地理院タイル （標高タイル（基盤地図情報数値標高モデル））を加工して作成」
> ("When you edit or process content, state that you did so, separately from the source credit." Example given: "Made by processing GSI Tiles (elevation tiles, Fundamental Geospatial Data DEM)".)

The app shows both credits.

**Bulk download / rate limits.** GSI publishes **no numeric rate limit**. Its terms for 地理院地図
(<https://maps.gsi.go.jp/help/termsofuse.html>) say:

> 「本サービスの正常な運用を妨げ、またはその恐れが生じる程度の負荷をサーバに与える通信に対して、予告なくアクセスの遮断を行う場合があります。」
> ("Access may be blocked without notice for traffic that puts enough load on the servers to disrupt, or risk disrupting, normal operation of the service.")

So the build script fetches one tile at a time with a pause and caches everything. The phone
downloads with only 4 parallel requests, and only the tiles inside your chosen areas.

Additional source credits required by GSI's tile list and shown in the app:
- Low-zoom photo (z9 to z13): 「Landsat8画像（GSI,TSIC,GEO Grid/AIST）, Landsat8画像（courtesy of the U.S. Geological Survey）, 海底地形（GEBCO）」
- Relief: 「海域部は海上保安庁海洋情報部の資料を使用して作成」

### OpenStreetMap (lifts & runs)
<https://www.openstreetmap.org/copyright>:

> "OpenStreetMap is open data, licensed under the Open Data Commons Open Database License (ODbL) by the OpenStreetMap Foundation (OSMF). In summary: You are free to copy, distribute, transmit and adapt our data, as long as you credit OpenStreetMap and its contributors. If you alter or build upon our data, you may distribute the result only under the same license."

> "Where you use OpenStreetMap data, you are required to do the following two things: Provide credit to OpenStreetMap by displaying our attribution notice. Make clear that the data is available under the Open Database License."

The app shows "© OpenStreetMap contributors" (linked to the copyright page) on the map at all
times, and names the ODbL with a link in the sources panel. The extracted files
`app/data/osm/*.geojson` are OSM data and remain under the **ODbL 1.0**.

Source file: Geofabrik's Chubu extract, <https://download.geofabrik.de/asia/japan/chubu.html>
(one file download per rebuild, so no per-query load on OSM servers). Geofabrik redistributes OSM
data under the same ODbL terms. The extract is processed by `.github/workflows/osm.yml` on GitHub
Actions (Actions tab, "Build OSM lifts & runs", Run workflow), because this build machine couldn't
reach Geofabrik. `python3 build/osm.py` does the same locally; `--overpass` switches to the
Overpass API, whose guideline is:

> "As a broad guideline to stay within safety margins, users are expected to send a maximum of about 10000 requests per day and keep their download volume below about 1 GB per day."

(<https://dev.overpass-api.de/overpass-doc/en/preface/commons.html>; that path sends one query per area, 5 in total.)

### Official resort trail maps (bundled, credited)
At the owner's request the resorts' own trail maps are bundled with each area's download and credited in the viewer ("Official trail map, © holder", season, source domain). They remain the resorts' copyright; we have seen no terms from these resorts that allow republishing (their sites could not be read from the build machine), so this is the owner's decision, not a licence. To keep them out of search results the page carries `<meta name="robots" content="noindex, nofollow">`, and `app/robots.txt` disallows everything (note: crawlers only read robots.txt at the domain root, so on a project site like this one the meta tag is what counts; the map JPEGs themselves can't carry a noindex header on GitHub Pages, but nothing links to them except the app's script).

Embedded now (build 20261215): all 15 resorts, 17 page images, 21.4 MB in total (shared maps are stored once: the Goryu/47 map, and the Hakuba Valley map, an extra for Cortina, Tsugaike and Iwatake). Madarao and Tangram share Madarao Mountain Resort's 2026-27 combined map, with Madarao's 2025-26 map & guide as an extra. Credit domains were checked against the resorts' official sites where possible; the maps print no web address (they use QR codes). Akakura Kanko, Seki Onsen, Akakura Onsen (a Myoko Tourism map, 2021-22) and the 2023-24 Cortina/Norikura joint map show "source site not confirmed". Seki Onsen's only copy is low resolution (680 px).

How to update: put the original files in `trailmaps-src/` (not served: Pages publishes `app/` only) with the names listed in `build/trailmaps.json` (first listed file found wins, so newest first), run `python3 build/trailmaps.py`, then bump and commit. Each page becomes a JPEG of up to 4096 px on the long side (quality 78, at most 2 pages per file) in `app/data/trailmaps/`, with a content hash in its address so phones re-download a swapped map. The script prints the web addresses printed in each PDF, to check the credit domains.

### Not used
Google Maps, Apple Maps and OpenSnowMap tiles are not used anywhere.

## Sizes

See `build/report.md` (generated) for tile counts and estimated MB per area and in total, and
`build/osm-report.md` for lift and run counts per resort. Sizes are estimated by sampling about
12 tiles per zoom level per layer. The storage panel shows the real downloaded size.

| Area | Resorts | Files | Est. MB | Photo z10-18 | Hillshade z10-16 | Relief z10-15 | Contours z12-15 | DEM | OSM lifts & runs |
|---|---|---:|---:|---:|---:|---:|---:|---:|---:|
| Tsugaike, Norikura & Cortina | Hakuba Cortina, Hakuba Norikura, Tsugaike | 4,196 | 98 | 3,641 / 60 MB | 289 / 19 MB | 96 / 10 MB | 91 / 1 MB | 78 / 8 MB | 69 kB |
| Happo One, Hakuba 47 & Goryu | Happo One, Hakuba 47, Goryu | 4,783 | 113 | 4,167 / 72 MB | 323 / 21 MB | 104 / 10 MB | 100 / 1 MB | 88 / 8 MB | 75 kB |
| Madarao & Tangram | Madarao, Tangram | 1,979 | 42 | 1,693 / 26 MB | 144 / 6 MB | 51 / 5 MB | 49 / 0 MB | 41 / 4 MB | 56 kB |
| Myoko Kogen: Akakura Kanko, Ikenotaira, Suginohara, Seki Onsen | Seki Onsen, Akakura Kanko, Ikenotaira, Suginohara | 5,117 | 119 | 4,459 / 79 MB | 345 / 21 MB | 114 / 9 MB | 106 / 1 MB | 92 / 9 MB | 77 kB |
| Lotte Arai | Lotte Arai | 2,379 | 56 | 2,040 / 36 MB | 171 / 8 MB | 61 / 6 MB | 57 / 1 MB | 49 / 5 MB | 20 kB |
| **Total** | | **18,454** | **428** | | | | | | |

Measured in the headless test: downloading **Happo One, 47 & Goryu** took 9.2 minutes and used **116 MB**
of real storage (estimate 114 MB). All five areas need about **428 MB** (estimate).

Elevation source used for the contours (share of DEM pixels): Hakuba areas 99.9% DEM5A (5 m laser)
and 0.1% DEM10B. Myoko areas 98.4% DEM5A and 1.6% DEM10B (10 m), where the 5 m data has gaps.


### Lifts & runs coverage (OpenStreetMap, extract dated 2026-12-14)

| Resort | Lifts | Runs | Named runs | Flag |
|---|---:|---:|---:|---|
| Hakuba Cortina | 12 | 32 | 24 | |
| Hakuba Norikura | 14 | 30 | 23 | |
| Tsugaike | 24 | 49 | 25 | |
| Happo One | 22 | 47 | 37 | |
| Hakuba 47 | 8 | 20 | 0 | **no run names** |
| Goryu | 14 | 25 | 0 | **no run names** |
| Madarao | 9 | 68 | 63 | |
| Tangram | 7 | 54 | 44 | |
| Seki Onsen | 6 | 17 | 4 | **few run names** |
| Akakura Kanko | 15 | 26 | 16 | |
| Ikenotaira | 7 | 23 | 5 | **few run names** |
| Suginohara | 10 | 37 | 16 | names patchy |
| Lotte Arai | 5 | 15 | 14 | |

`build/osm-report.md` also compares OSM lift counts with GSI's ropeway lines and flags most
resorts as THIN on lifts. That comparison over-counts GSI (its lines are split at tile edges and
stations), so treat it as a prompt to eyeball the map, not proof of missing lifts. OSM is
volunteer data: lifts can be missing, renamed or removed, and difficulty is what a mapper entered,
not the resort's official grade.

### Guide notes (from your powder guide)

`build/guide-points.json` holds 25 zone, gate and rule notes from the user's own powder field guide
(Hakuba and Myoko; mainly Powderhounds). `python3 build/guide.py` places each at a named OSM lift
or run (lift top/bottom picked by GSI elevation; Mt Maeyama at its GSI summit label) and writes
`app/data/guide.json`. All 25 fall inside the existing download areas, so no area was widened.
Update 16 Dec 2026 (Powderhounds review): 7 notes fixed, 16 points added (41 in all; new ones at fixed
coordinates from the review), and 25 **outlined zones** from `build/guide-zones.geojson`, added by
`guide.py` as polygons. The app draws them as outlines with a 6% fill (slope shading stays readable;
the fill makes the inside tappable): solid when traced from OSM runs (confidence medium or better),
dashed with "(estimate)" when read off a trail map (low or low-medium, may be 100 to 300 m off).
Tapping a point or gate wins over the zone around it. `placed_from` stays in the build file only.
The **Guide notes** switch in the layers sheet shows them; tap a point for its note. `app/guide.html` is the reference page
(cached offline). Left out on purpose: condition ladders, "prioritise when" advice, wind and aspect
tips, trip dates, bases and drive times. The guide has no touring routes with positions, so no
route lines were added: draw your own or import a GPX. Items the guide names but OSM can't anchor
(e.g. Seki Onsen's lifts, Tsugaike's individual gates) are listed under `not_placed`.

### Slope, compass, screen and position tools

**Slope shading method.** Slope is computed on the phone from the stored GSI DEM5A tiles (5 m laser survey,
heights to 0.01 m; any gaps filled from DEM10B). Each z15 tile is read with a border from its 8 neighbours (no
seams), lightly smoothed (Gaussian, sigma 1.5 px, about 6 m) and run through Horn's 3x3 method. Without the
smoothing, 5 m micro-relief broke faces into speckle; on Kurobishi it cuts speckle from 17% to 7% of pixels
with almost no change in the share of ground at 30° or more (52% to 51%), but the single steepest pixel reads
54° instead of 60°: short steps of a few metres are averaged out. The tint is drawn above the 10 m contours and
below the 50 m lines, so dense contours don't slice it into stripes. The legend is one short block; ⓘ opens
the longer note.

- **Slope** (toggle, off by default): colours slopes 30–35°, 35–40°, 40–45° and 45°+. Computed on
  the phone from the GSI 5 m elevation tiles already in each download (DEM5A, gaps filled from
  DEM10B), so it needs no extra storage and works offline. DEM10B alone is built from old map
  contours and shows false terraces, so it is never used on its own. The legend stays on screen:
  "Slope angle only, not avalanche risk". Unshaded ground is not safe.
- **True-north compass:** the iPhone compass is magnetic. The heading cone subtracts the local
  declination from GSI's 2020.0 table (`app/data/declination.json`, 7°40′ to 8°20′ W here;
  source: 国土地理院 磁気図2020.0年値 偏角一覧, 国土地理院技術資料, no application needed).
- **Awake** (keep screen on) uses the Screen Wake Lock API so GPS keeps running while you navigate.
  If iOS refuses it, the app says so and suggests Auto-Lock: Never. It costs battery.
- **Share** (share position) shows large decimal and degrees-minutes-seconds coordinates, accuracy and map
  elevation, with **Text message** (SMS can get out on weak signal) and **Copy**. Nothing is sent
  unless you tap. Japan emergency: 110 police, 119 fire/ambulance/rescue.
- **Guide** notes open in a panel over the map, so the map and GPS keep running.

## Hosting (free, HTTPS)

The app is static files in `app/`. Service workers and GPS need HTTPS. Two free options, and
neither needs a Mac:

### A. GitHub Pages (recommended; workflow included)
1. Create a **public** GitHub repository (GitHub Pages is free for public repos) and push this repo to its `main` branch.
2. On GitHub: **Settings → Pages → Build and deployment → Source: GitHub Actions**.
3. The included workflow (`.github/workflows/pages.yml`) publishes `app/` on every push. Open the **Actions** tab and wait for the green tick.
4. Your URL is `https://<your-user>.github.io/<repo-name>/`.

Only the app and the contour tiles (a few MB) are hosted. The large aerial and terrain tiles go
straight from GSI to your phone, so the site stays far below GitHub Pages' 1 GB limit.

### B. Cloudflare Pages (alternative)
Cloudflare dashboard → **Workers & Pages → Create → Pages → Upload assets**, then drag in the
`app` folder. You get a `https://<name>.pages.dev/` URL.

## Install on iPhone (Home Screen)

Do this **at home or the hotel on wifi**, before you head into the mountains.

1. Open the site URL in **Safari** (not Chrome, and not an in-app browser).
2. Tap **Share** (square with an up arrow) → **Add to Home Screen** → **Add**.
3. Open **Japan Ski Maps** from the Home Screen (not from Safari: a Home Screen app keeps its own storage).
4. Read the first screen and tap **I understand, start GPS**. Allow **location** ("While Using the App"). When asked about motion and orientation, allow it too: that turns on the compass heading cone.
5. In iPhone **Settings → Privacy & Security → Location Services → Safari Websites** (or the Japan Ski Maps app entry), make sure **Precise Location** is on.
6. Tap **Offline** (bottom of the right-hand strip). Tick the areas you want, tap **Download selected**, and keep the app open with the screen on (the app asks iOS to keep the screen awake while downloading). Wait until every ticked area shows **Fully stored ✓**. If any shows **MISSING**, tap **Download / resume** again.
7. **Test before you go:** turn on **Airplane Mode** (wifi off too), force-quit the app, reopen it, and check that Satellite, Terrain, Blend and Lifts & runs all draw at your resort. Then walk outside: the blue dot should move.

To update after a rebuild, open the app on wifi: the new version loads on the next launch. Stored
tiles are kept.

## Using it

- **Resort switcher** (top left) jumps to any of the 15 resorts.
- **Layers** (top right) opens a sheet with the base map (**Satellite / Terrain / Blend**; Terrain is the default, and a base map the user picks is kept: it is saved with a `modeUser` mark, and a saved Satellite or Terrain from before this change is kept too, while an unmarked saved Blend, the old default, becomes Terrain), the contour slider and switches for Lifts & runs, Guide notes and Slope angle. In Blend, the slider sets contour opacity (default 85%). Contours are near-white with a thin dark edge on the photo, and brown on Terrain's pale topo base, with darker 50 m index lines.
- **Ski area outline** (Layers sheet, on by default; switching it off is remembered) draws OSM `landuse=winter_sports` polygons as a navy dotted line: an *approximate ski area, not the patrolled boundary*. Inside the line does not mean in bounds. The first screen says so every time the app opens. Fit per resort is in `build/osm-report.md` ("Ski area outlines").
- **Gates** from the guide notes have their own orange gate sign and "GATE:" label, shown from zoom 11 whenever Guide notes are on, ahead of other labels.
- **Lifts & runs** overlays OSM lifts (yellow with end-station dots, named) and runs coloured by OSM difficulty with a white outline: green easy, red intermediate, black advanced/expert/freeride, grey when OSM has no difficulty. Ski roads and cat tracks are dashed: OSM `piste:type=connection` (dark; only one is mapped in these areas) and easy runs whose name says road (林道, 迂回路, ロード, Road, Traverse, Connection; green). Most ski roads here are mapped as plain easy runs, so many stay solid. Names use English where OSM has it, otherwise Japanese. OSM difficulty in Japan is patchy. It works on every layer.
- A slim navy **Japan Ski Maps** header (one 44 px row below the status bar) holds the resort picker. The map starts below it and runs to the bottom edge of the screen; Layers and North sit just under the header, and the bottom controls sit just above the home indicator.
- Every button has a short label under its icon. **Me** centres on you and follows until you pan.
- **Rotation and compass.** Two fingers rotate the map. The **North** button (top right) has a needle that shows which way north is. Tap it on a rotated map to snap back to north up. Tap it on a north-up map for **heading up**: the button turns blue and the map turns as you turn, using the compass (or GPS course when moving). Tap again to return to north up. Rotating by hand also leaves heading up.
- The readout shows position, **± accuracy in metres** (amber above 30 m), GPS altitude, and the **map elevation** under the dot from the stored GSI DEM.
- **✎ Lines:** *Import GPX* (tracks, routes, or waypoints in order) or *Draw a line* (tap points, Undo, Save). Lines are saved on the phone, work offline, and show on every layer.
- A red warning box at the top (**⚠ Offline map incomplete**) warns if any downloaded or ticked area has missing tiles. It is different from the thin red line across the very top, which only means a track is recording.
- **Help** (right column, under North) opens a one-page *How to use*: before you leave home, on the hill, limits, and what the official trail maps mark that this map doesn't.
- **SOS** (bottom right, was Share): coordinates in large print with accuracy and fix age, call buttons for 119 (fire, ambulance, rescue) and 110 (police), then the emergency number for the resort the user is in (by its OSM outline) or, outside every resort, the start resort: the ski patrol where the resort publishes one (Happo One, Lotte Arai), otherwise its emergency line or office, labelled with what it reaches and the source and season. Numbers were checked on 16 Dec 2026 and live in `RESCUE` in app.js; Akakura Onsen's is unconfirmed (resort site offline). Each number dials as `tel:+81…` so it works on a roaming Australian SIM, and shows the domestic form. A collapsible list gives every resort's numbers, and a note says office lines may not answer outside lift hours (for injury call 119, or tell any lift staff), *Text my position* and *Copy my position* (a map link for a text). Works offline.
- **Track**: one tap on **REC**, the bottom button of the right-hand stack (same size as the others, placed away from Me), starts recording; another tap stops it. Off, it shows a red ring. Recording, the button fills red with a slow pulse (steady under Battery saver or reduced motion) and a 3 px red line runs across the top of the screen over every panel. Starting also turns on **Awake** and, with a GPS fix inside a map area, centres the map on you in follow mode like **Me** (outside the map areas or with no fix the map stays put; stopping never moves it). Stopping turns Awake off again if REC turned it on. If the app is closed while recording, the track carries on when it is reopened, and the first tap (OK on the safety screen, or any touch on a later open that day) turns Awake back on. The Lines panel has the same switch plus export. It records your position whenever the app is open, saved point by point on the phone (survives closing the app), drawn in orange, exported as GPX. iPhone gives web apps no position while the screen is locked, so the track has gaps then; a gap over 90 s starts a new segment. The position line at the bottom left only shows information now; tapping it opens coordinates and details.
- **Battery saver** (Layers): one GPS fix every 20 s instead of continuous. **Dark map** (Layers): dimmer photo, dark Terrain with light contours, white outline dots. Neither changes button sizes. Savings not measured [?]: screen brightness matters most.
- **Self-check** (Offline panel): checks every stored block and file for each downloaded area (tiles, lifts, runs, outlines; every tile of each block must be there and three are read back), checks the app itself is stored and whether storage is persistent, and lists anything missing per area. A one-tap airplane-mode test.
- **Opening screen** (17 Dec 2026): the page paints an inline navy opening screen (logo, "Opening…") before anything is read from storage; `style.css` and the MapLibre CSS load without blocking the first paint (`media="print"` swapped on load) and the scripts are `defer`. The screen lifts once both stylesheets have loaded and `init()` has run (45 s failsafe); after 3 s it explains that opening the stored maps can take a few seconds. Online, the service worker gives the app's own files 1.5 s in storage before using the network copy, and it no longer waits for a cache to open before starting a lookup. On the phone a ~12 s white screen was seen before first paint with every area stored; the likely cause [?] is iOS's first storage access after launch on a store of 30,000+ files. This change makes the app paint and explain at once; the tile store (below) is the fix for the store size.
- **Tile store** (17 Dec 2026): map tiles live in one IndexedDB database (`skimap-tiles2`): store `tiles` holds one record per tile with its bytes as an ArrayBuffer (key `layer/z/x/y`; an empty buffer means the source has no tile there, served as 404), and store `done` holds one small record per area and block of 16 x 16 tiles (8 x 8 from z17), written in the same transaction as the block's tiles, so a block is stored whole or not at all. Checks (launch, Check all) read the `done` keys (about 800) plus a few hundred small-file lookups: about 0.5 s with every area stored, was 4 s. Tiles shared by two areas are stored once; deleting an area keeps every tile another area still uses. Small files (lifts & runs, trail map pages, the 152 overview tiles) stay one Cache Storage entry each, in `files-v2`. A stopped download resumes block by block. Storage full while writing gives the "Phone storage is full" message; any other error gives "Download stopped (...). What's stored is kept". Self-check reads every stored tile back and checks it is whole (`tileWhole`: a PNG ends with its IEND chunk, a JPEG with its end marker, a contour file parses as protobuf to its last byte; an empty record is allowed only for the two DEM layers, since every other tile in the five areas exists at the source). Damaged tiles are deleted and their block marked not stored, so Download / resume re-fetches only those tiles; it reports the count per layer. Downloads check each tile the same way before storing it, from any source, and use `cache: 'no-store'`, which the service worker passes straight to the network, so a damaged stored copy is never stored again. **Seam fix** (17 Dec 2026): on the phone, Happo One showed a sharp horizontal line near the lower lift bases, with the full contours and crisp shading above it and only the 50 m contours and blurrier shading below, while Self-check said every tile was stored. Every tile there exists at the source (checked), so those records were present but damaged (cut short or empty), most likely carried over from the old Blob format during the repack [?]; the map can't draw such a tile and falls back to the lower-zoom one. Before this build Self-check only checked a tile record existed. **History and migration**: before 17 Dec 2026 each tile was one Cache Storage entry (`tiles-v1`, 33,000 files with every area stored); a ~12 s white screen was seen at launch on the phone, and `Cache.keys()` failed past about 15,000 entries in Chromium. Build 20261217022529 packed each block into one Blob (database `skimap-tiles`, store `bundles`); on the phone, maps then came out patchy (blurry squares, contours missing in some tiles, even online), which fits iOS failing to read some tiles back out of those Blobs [?] (not reproducible in Chromium, where the same store drew cleanly). Now the service worker reads an old-format tile in full before serving it, so one that won't read back falls through to the other stores and the network instead of reaching the map broken. Areas still in either old format show "Stored the old way"; Download / resume repacks them, taking each tile from the old store where it reads back (no download) and otherwise from the network, and removes the old copy once its block is written. The old Cache Storage store and the old database are deleted when no area needs them. The new store is a separate database rather than an upgrade of the old one: in testing, the previous build's service worker held the old database open and blocked the upgrade, which froze tile loading after the update. Self-check reports how many old-format blocks don't read back on the phone. **Read-back at launch**: on the phone, build 20261217022529 showed every area "Fully stored" while the browser reported 33 MB in use against about 880 MB of maps: the list of stored blocks was there, the tile data wasn't. So "Fully stored" now also means readable: at each launch a few random tiles of every area are read back (from the new store, or from old-format Blobs for areas still in that format). An area that fails shows "STORED TILES DON'T READ BACK" or "Old format, and this phone can't read it back: NOT usable offline", and the red warning bar says it is not usable offline; Self-check then marks the failed blocks missing so Download / resume refills them. The Offline panel also says when the phone reports much less storage in use than the stored areas need. Persistent storage is requested at launch as well as at download. The "downloaded" figure starts again from 0 when an area is repacked (it used to add the repack to the old download, showing about twice the area's size). Measured on 17 Dec 2026 by downloading all five areas in headless Chromium (Blob format; the tile bytes are the same now): Hakuba North 178 blocks, 197 MB; Hakuba Central 222, 299 MB; Madarao & Tangram 99, 89 MB; Myoko Kogen 182, 191 MB; Lotte Arai 120, 110 MB (tiles plus files); 891 MB in all with the shared overview tiles; 28 min on a fast connection. Cold launch offline with all of it stored: opening screen gone in about 0.4 s, Happo One tiles at z16 in 0.5 to 1.7 s (desktop browser, not an iPhone). Background: the old store's `Cache.keys()` failed past about 15,000 entries in Chromium ("Operation too large") and a ~12 s white screen was seen on the phone at launch with every area stored; the large file count is the likely cause [?].
- **Safety screen once a day**: the first-screen notice ("This is a map, not a safety tool") shows on the first open of each calendar day, by the phone's local time (stored as `introDay`); later opens that day go straight to the map. The compass and a resumed track's Awake need a tap on iPhone, so on those opens they start at the first touch.
- **Opening fly-in and start resort**: the app opens over Japan and, after the first screen (or at once if it was seen today), asks for location if no answer is stored, waits for the answer (up to 20 s, or 5 s where the phone can't report the permission state), then flies in to the start resort (Happo One until changed in **Layers, Start-up**; stored on the phone as `homeResort`). Tap or drag the map to skip; Me, REC or picking a resort also ends it. Reduced-motion settings jump straight there. **On the mountain it is skipped**: if GPS already has a fix inside a map area once location is answered (or before the flight takes off), the map opens on your position and follows you, as Me does. Launch never waits for GPS: with no fix yet, or outside every area, the flight plays, and a fix that arrives mid-flight lets it finish. If location was allowed on an earlier launch, GPS starts at load (behind the safety screen when it shows) so a fix has a chance to be ready. The top Resort menu names the resort whose OSM ski-area outline holds the centre of the map, updated when each move ends (not during the opening flight), and shows "Resort…" when the centre is outside every outline or the lifts & runs file for that area isn't stored. A resort just picked from the menu, or flown to at launch, stays named until the user moves the map, because some stored resort centres (Iwatake, Goryu) sit just outside their OSM outline. To keep the flight from showing blank grey, a small set of low-zoom GSI tiles (photo and shaded relief: all Japan at z5, central Honshu at z6, the Hakuba to Myoko corridor at z7 to z9, the resorts at z10; 76 tiles, about 6 MB) is stored once, shared by every area download, and fetched in the background on launch. Online, the flight waits up to 1.5 s for them first. They count in each area's file total and in Self-check.
- **Official trail map** (Layers, then Official trail map): the resort's own trail map, full screen; one finger pans, two fingers zoom, double tap zooms in or back out; multi-page PDFs get a Page button. The season is always shown in a strip under the bar: green when it is this season, amber with "older map" when it is an earlier season or unknown. Built-in maps come with the area download; **Replace** under **Offline, Official trail maps** puts your own file in place of the main map and **Use built-in** goes back. Extra maps (e.g. the Hakuba Valley map, Akakura Kanko's no-skiing map) follow the main one; the arrow button steps through them. A PDF is converted on the phone (pdf.js, Apache 2.0, in `app/vendor/pdfjs/`, loaded only when you add a PDF, so do that online) to JPEG pages of up to 4096 px on the long side (at most 4 pages, under iPhone's 16-megapixel canvas limit); a picture is kept as is or scaled down to the same limit. Maps live in IndexedDB (`skimap` store `trailmaps`), work offline and are counted by Self-check. Resorts without one show "No trail map stored".
- If the phone runs out of storage during a download, the download stops and says so, rather than retrying.

## Rebuilding / adding a resort

```sh
pip install numpy pillow scipy scikit-image shapely pyproj mapbox-vector-tile osmium
python3 build/build.py            # everything (downloads are cached in build/cache/)
python3 build/build.py --areas hakuba-central   # rebuild contours for one region only
python3 build/osm.py --refresh    # refetch the Geofabrik extract and rebuild lifts & runs
                                  # (or run the "Build OSM lifts & runs" workflow on GitHub)
```

To add a resort, add one entry to `resorts.json`:

```json
{"id": "iwatake", "name": "Iwatake", "region": "Hakuba", "area": "iwatake", "area_name": "Iwatake",
 "center": [36.7241, 137.8479], "lift_bbox": [36.712, 137.835, 36.738, 137.870]}
```

`lift_bbox` is `[south, west, north, east]`. The build picks up GSI's lift lines inside it, adds
any `extra_points` (summits, drop-ins) and `exit_roads` (polylines), and buffers the result by
1 km (`buffer_m`): the **core**. The download area adds a **touring ring** `RING_M` (2 km, in
`build/build.py`) beyond the core, drawn around the core plus any `touring_points` (summits reached on
skins: Norikura-dake, Karamatsu-dake, Goryu-dake, Mt Myoko, each checked against a matching GSI DEM peak).
Every layer is full detail in the ring except the aerial photo, which stops at z17 there (`RING_MAXZ`) and
is enlarged beyond; z18 photo covers the core only. Areas overlap slightly (Hakuba North and Central); the
overlap is kept so each area works alone; a tile in the overlap (about 1,300) is stored once and shared. Give the same `area` as an existing entry to merge adjoining resorts into one
download.

## Testing

`node test/offline-test.js hakuba-central` serves the app locally and downloads the area through
the app's own storage panel. It then **stops the web server and switches the browser offline**,
reloads, checks every layer at the worked-example point from zoom 13 to 20, moves the GPS, and
reads the storage panel. For Hakuba Central, Hakuba North and Myoko it also checks a point in the
touring ring (below Karamatsu-dake, Hakuba Norikura-dake, Mt Myoko): contours from z15 to z20 on
Terrain, then after a fresh reload a jump straight to satellite z18.5 and z20, where only the z17
photo is stored and the app draws it enlarged. Screenshots and `results.json` go to `test/out/`.

`node test/desk-test.js` simulates the trip's likely failures at iPhone 14 size: no signal at all,
self-check, a fake GPS walk down the longest named run with track recording, a cold start after a
simulated week unused (browser closed, reopened offline with the clock 7 days ahead), a weak signal
(connections that never answer) and a phone that runs out of storage mid-download (the tile
store refuses to write after 200 tiles).

`node test/migrate-test.js <old app dir> app madarao-tangram 8786` checks the move from an old tile
store: it downloads the area with an old build (`git worktree add /tmp/old eb1c930` for the per-tile
Cache Storage store, `0ee959f` for the Blob bundles), switches to the current build, checks the old
maps still work offline, runs Self-check, repacks with Download / resume while counting map downloads
(0 expected), then goes offline again and runs Self-check. With `CORRUPT=6` and the `0ee959f` build,
six old bundles are cut short first, as if the phone couldn't read them: the repack must download
those tiles and end fully stored.

## Known limits

- **GPS stops when the screen locks or the app goes to the background.** iPhone web apps can't track in your pocket, so the app records no track. Keep the screen on while you navigate (the app requests a screen wake lock during downloads; support in Home Screen apps varies by iOS version [?]).
- **This is a map, not a safety tool.** No avalanche, snowpack, hazard or route information, and contours can be wrong, especially on cliffs, cornices and steep gullies, where a 5 m elevation model smooths the terrain.
- **Contours** are computed from a 5 m DEM (10 m where the 5 m data has gaps) and lightly smoothed. Small features under about 10 to 15 m aren't shown. Snow depth isn't modelled: the DEM is the summer ground surface.
- **Imagery** is GSI's latest seamless aerial photo, mostly snow-free and from mixed survey years, with visible seams between source photos. Beyond zoom 18 the photo is enlarged (blurry), and in the touring ring beyond zoom 17; contours stay sharp to zoom 20.
- **Terrain layer** detail stops at zoom 16 (hillshade) and 15 (relief), which are GSI's own maximums. Beyond that it's enlarged, with sharp contours on top.
- **Heading.** The cone shows course over ground when moving above about 2.5 km/h, otherwise the iOS compass (`webkitCompassHeading`), converted from magnetic to true north with GSI's declination table. Phone compasses drift near metal, cars and lift pylons: check against the map.
- **Readout.** One compact line: map elevation and GPS accuracy, or "Outside map areas" in orange when you're beyond every downloaded area. Tap it for coordinates, GPS altitude, the elevation source and compass detail. The readout, scale bar and credits share one solid block at the bottom left; ⓘ opens sources and the safety note. Controls use solid white backgrounds and dark icons on purpose: pale, see-through styling washes out in glare on snow.
- **Panels.** Every panel keeps its title and a 44 px ✕ pinned below the status bar, stays clear of the home indicator, and closes when you tap outside it. In Offline storage the Download and Check buttons stay pinned at the bottom of the list.
- **Lifts.** Yellow with a dark outline and a dot at each end station, so they stand out from runs (green, red, black) and contours on every base layer. While slope shading is on they turn white, because the 30-35° band is also yellow.
- **GPS altitude** from the phone is less reliable than the *map elevation* line, which reads the stored DEM under the GPS dot. Both are shown.
- **Storage.** iOS can evict website data that isn't used for a while. A Home Screen web app gets more protection, and the app asks for persistent storage, but iOS decides [?]. Open the storage panel the night before a tour: anything missing shows in red.
- **Downloads** happen only while the app is open in front, on wifi. There's no background download on iOS.
- **Area outlines** come from GSI lift lines plus a 1 km core buffer and a 2 km touring ring (enlarged 16 Dec 2026; earlier downloads show as incomplete until resumed). Exit roads and touring summits were added from GSI place labels (see `resorts.json`), are approximate, and won't cover every possible line. Check that your planned line is inside the dashed cyan outline.
- **Lifts & runs** come from OpenStreetMap and are incomplete in places (no run names at Hakuba 47 and Goryu; few at Seki Onsen and Ikenotaira). They're for orientation only.
- **Guide points are approximate and unofficial.** They mark the named lift or run, not a zone's edges or a gate's exact spot, and come from third-party guides that may be out of date.
- **Contours stop at the dashed area outline**, so outside a downloaded area you get photo and terrain shading only.
- **Not verified on a real iPhone by me.** Testing ran in headless Chromium with the network cut and GPS simulated. Real-device checks (Safari install, airplane mode, real GPS, iOS storage behaviour) are the steps in *Install on iPhone* above.

## Updates and the service worker

The page is fetched from the network first, while `style.css` and `app.js` carry a `?v=<build>` and the
service worker only serves an exact match from its cache, so a new page can't be paired with an old
stylesheet or script. (Before build 20261214, an older worker could do exactly that: iPhones showed black
icon shapes, no Layers or North button and no two-finger rotate.) As a safety net, `index.html` checks
that the stylesheet and script it got carry its own build number; if not, and the phone is online, it
removes the service worker and reloads once. Stored map tiles are kept.

## Name, logo and icon

The app is called **Japan Ski Maps**. The logo (`build/logo/logo.svg`, rendered by `build/logo/render.js`) is a
white peak with navy contour lines and a red sun on navy; it is the home-screen icon (`icons/apple-touch-icon.png`
180 px, `icon-192/512.png`, plus `maskable-192/512.png` with the art inset for Android's round masks) and sits
small in the header. iOS keeps the name and icon from when the app was added: to see the new ones, delete the
Home Screen icon and add it again from Safari. On iOS that also deletes the app's stored data (offline map areas,
saved lines), so do it on wifi and download the areas again afterwards.

## Full-screen height on iPhone

Some iOS versions give a Home Screen app a layout height shorter than the screen, which left a black band at
the bottom. An inline script in `index.html` sizes the page to the screen height in Home Screen mode (and
leaves Safari alone); tap the readout to see "Display: screen …, window …, using … px".
