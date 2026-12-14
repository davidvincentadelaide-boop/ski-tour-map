# Ski-area outline check against GSI lift lines

Independent check: share of each resort's GSI lift and ropeway length (government base map) that lies inside its OSM `landuse=winter_sports` outline, with 30 m tolerance. GSI publishes no ski-area polygons, only name labels, so this tests whether lift-served terrain is covered, not where the edge is. Where GSI and OSM disagree, either can be out of date.

| Resort | OSM outline | GSI lift km | GSI lift length inside outline | Outline north/south vs GSI lifts | Note |
|---|---|---:|---:|---|---|
| Hakuba Cortina | Hakuba Cortina (way/773558919) | 5.6 | 83% | matches | 4 GSI lift line(s) mostly outside (around 36.7742, 137.8932) |
| Hakuba Norikura | Hakuba Norikura Onsen Ski Resort (way/546849385) | 6.8 | 100% | matches |  |
| Tsugaike | Tsugaike Kogen (way/773558920) | 22.9 | 95% | lifts reach 593 m further north | 2 GSI lift line(s) mostly outside (around 36.7699, 137.8267) |
| Happo One | Hakuba Happo One (way/771668333) | 16.2 | 100% | matches |  |
| Hakuba Iwatake | Hakuba Iwatake (way/773558921) | 12.7 | 87% | matches | 4 GSI lift line(s) mostly outside (around 36.7187, 137.8525) |
| Hakuba 47 | Hakuba 47 (way/771665619) | 4.3 | 100% | matches |  |
| Goryu | Hakuba Goryu (way/771665618) | 8.6 | 100% | matches |  |
| Madarao | Madarao Kogen Mountain Resort (way/997044732) | 6.1 | 100% | matches |  |
| Tangram | Tangram Madarao Ski Circus (way/997044731) | 3.9 | 100% | matches |  |
| Seki Onsen | Seki Onsen Ski Area (way/937100228) | 0.9 | 100% | matches |  |
| Akakura Kanko | Akakura Kanko Ski Resort (way/937100226) | 8.9 | 94% | lifts reach 123 m further north | 1 GSI lift line(s) mostly outside (around 36.8953, 138.1460) |
| Akakura Onsen | Akakura Onsen Ski Area (way/937100227) | 6.3 | 100% | matches |  |
| Ikenotaira | Ikenotaira Onsen ALPEN BLICK Ski Resort (way/937086873) | 7.4 | 100% | matches |  |
| Suginohara | Myoko Suginohara Ski Resort (way/937086872) | 10.4 | 100% | matches |  |
| Lotte Arai | ARAI SNOW RESORT (way/937101624) | 6.8 | 100% | matches |  |

## Official trail maps (Drive: "Japan 2027 / 05 Ski maps")

The Drive connector returns each map's printed text (OCR), not the picture, so no map was laid over the outlines. What follows comes from the maps' own wording. Confidence: **low** for anything about position, because trail maps are artistic panoramas, not to scale. **Medium to high** for which features exist, where the text names them.

| Resort | Map | What it marks that the OSM outline does not show | Patrol / emergency number printed |
|---|---|---|---|
| Happo One | happo-one_2025-26.pdf | Backcountry gates, area boundary, closures | Ski patrol 0261-72-3704 |
| Tsugaike | tsugaike-kogen_2024-25 (marked copy) | Prohibited areas; TSUGAPOW DBD powder area and gate; kids' tree run area; "Snow Resort Management Boundary"; rescue or search in no-skiing zones is charged | Patrol station marked, no number |
| Norikura | norikura_2024-25.pdf | Backcountry gates (incl. Mt Hieda), self-responsibility area, prohibited area, tree areas | None (hotel number only) |
| Cortina | hakuba-cortina_2023-24.pdf (two seasons old) | Several entry points (入山口), tree area, no-skiing area, Cortina–Norikura boundary line | None |
| Hakuba 47, Goryu | hakuba-47 / hakuba-goryu 2025-26 | No readable text (image-only PDF) | Not found |
| Madarao | madarao_2025-26.pdf | No readable text (image-only PDF) | Not found |
| Tangram | tangram_2024-25.jpg | No-skiing areas, tree run area, separate Tangram and Madarao boundary lines | First-aid room marked, no number |
| Akakura Kanko | akakura-kanko_no-skiing_2025-26.pdf + trail map | Separate no-skiing map: closed areas and ski area boundary; Hotel A and Champion A courses may close; ungroomed zones around Champion | Not found |
| Akakura Onsen | akakura-onsen_2021-22 (Myoko tourism, four seasons old) | "Skiing outside the courses is prohibited" | Patrol marked, no number |
| Suginohara | suginohara_2025-26 (marked copy) | Outside the managed area is prohibited, rescue costs charged; two powder zones of about 800 m on Super Giant | Emergency contact (resort office) 0255-86-6211 |
| Seki Onsen | seki-onsen_2025-26_stitched.png | Backcountry course (off-course area), powder zone, "dead zones" | Not found |
| Lotte Arai | lotte-arai_2025-26.pdf | Several "Strictly Off-Limits Zones", free-riding zone gates, off-piste advanced and expert terrain | Not found |
| Iwatake, Ikenotaira | none in the folder | | |

What changed in the app: these notes appear in the help page ("What the official trail maps mark that this map doesn't"), and the two numbers above are in the SOS sheet with their source. No outline was moved: without an overlay there is no basis for a new line, and a hand-drawn edge would look more exact than it is.
