# Ski-area outline check against GSI lift lines

Independent check: share of each resort's GSI lift and ropeway length (government base map) that lies inside its OSM `landuse=winter_sports` outline, with 30 m tolerance. GSI publishes no ski-area polygons, only name labels, so this tests whether lift-served terrain is covered, not where the edge is. Where GSI and OSM disagree, either can be out of date.

| Resort | OSM outline | GSI lift km | GSI lift length inside outline | Outline north/south vs GSI lifts | Note |
|---|---|---:|---:|---|---|
| Hakuba Cortina | Hakuba Cortina (way/773558919) | 5.6 | 83% | matches | 4 GSI lift line(s) mostly outside (around 36.7742, 137.8932) |
| Hakuba Norikura | Hakuba Norikura Onsen Ski Resort (way/546849385) | 6.8 | 100% | matches |  |
| Tsugaike | Tsugaike Kogen (way/773558920) | 22.9 | 95% | lifts reach 593 m further north | 2 GSI lift line(s) mostly outside (around 36.7699, 137.8267) |
| Happo One | Hakuba Happo One (way/771668333) | 16.2 | 100% | matches |  |
| Hakuba Iwatake | Hakuba Iwatake (way/773558921) | 12.7 | 12% | lifts reach 1087 m further north | 35 GSI lift line(s) mostly outside (around 36.7234, 137.8479) |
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
