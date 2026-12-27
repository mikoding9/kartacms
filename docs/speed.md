# Speed: goals and measurements before 1.0

The goals were written down first (M46), then measured, then the small things fixed. [Benchmarks](benchmarks.md) says how much memory kartaCMS needs; this page says how fast it is, and where it is not fast enough yet.

Measured on 26 December 2026, on the code that becomes 0.9.0, with the scripts in `scripts/speed-test`.

## In short

| Case | Goal | Result | Met |
|---|---|---|---|
| First map on a slow phone | First paint in 1.8 s, data in 4 s (sample map: 6 s), 600 KB | First paint in 3.8 s, data in 6.5 s (sample map: 7.7 s), 664 KB (767 KB) | **No** |
| Tiles under load, 50 at once | 95% of live tiles in 500 ms; cached and published in 100 ms | Live 578 ms; cached 32 ms; published 20 ms | Live: **just missed**. Cached, published: yes |
| Tiles under load, 200 at once | Only orderly failures, 95% in 2 s | Live 1.7 s, cached 127 ms, published 73 ms, none failed | Yes |
| The same, for a live layer seen whole | The same goals | A tile takes 2.2 s alone, 8 s with 50 at once, and fails from 200 at once | **No** |
| Panel with 500 layers and 200 maps | Pages in 1 s, search in 300 ms, calls in 200 ms, nothing unpaged | Pages in 0.25 to 0.32 s, search in 0.28 s, calls in 48 ms at most; the list of maps is not paged | Yes, but for the list of maps |
| Upload of 1 GB | A layer, worker under 1.5 GB, loaded in 10 minutes, first tiles in 2 s | A layer of 2,528,100 polygons, worker at 365 MB, loaded in 46 s; **its first tiles fail** until it is published | Upload: yes. First tiles: **no** |
| Map with 100 layers | Style in 200 ms, viewer and editor in 3 s, no request per layer | Style in 3 ms, viewer 0.5 s, editor 2.0 s; the editor asks for each layer's styles | Yes, but for the editor's 100 requests |

## The machine

- A MacBook Pro with an Apple M4: 10 cores (4 fast, 6 slow), 16 GB of memory, macOS 26.5, on battery, not in low power mode.
- Docker in OrbStack 2.2.5, which had all 10 cores and 8 GB of memory. The worker's limit was its default of 3 GB; nothing else had a limit.
- The whole of kartaCMS on that one machine: `deploy/compose.yaml` with PostgreSQL 18, RustFS, Hatchet Lite and Caddy, all settings at their defaults (10 database connections, of which 7 are for what visitors ask). The scripts and the browser ran on the same machine and took processor time too.
- A laptop is not a server. Its cores are faster than a small rented server's, by about 7 times for loading data: 87 MB of GeoJSON loaded in 4 s here and in 28 s on 2 rented cores (M44). Read the times as the best case, and the shapes (what grows, what fails first) as true anywhere.

## Goals

Each goal is what a visitor or an admin feels. Where a number comes from is beside it.

| Case | Goal | Where the number comes from |
|---|---|---|
| **First map on a slow phone.** A visitor opens a public map for the first time: a mid-range phone (processor slowed 4 times), slow 4G, nothing cached. | Something to see within **1.8 s**; the map's data drawn within **4 s** for a map with one vector layer and within **6 s** for the sample data map; at most **600 KB** transferred before the data shows. | Core Web Vitals: first contentful paint is good up to 1.8 s, largest contentful paint needs improvement from 2.5 s and is poor from 4 s. A map cannot draw before its script, style and first tile have come one after the other, so its data gets the 4 s. The sample map has two layers, a page and charts. |
| **Tiles under load.** Visitors read tiles of one layer of 200,704 polygons at the same moment. One visitor's map asks for 6 to 12 tiles at once, so 50 requests at once are 5 to 10 people who move the map in the same second. | With **50 at once**: 95% of live tiles within **500 ms**, of cached and published tiles within **100 ms**, none failed. With **200 at once**: nothing fails except with an orderly 503, and 95% within **2 s**. | M44 measured 95% of live tiles within 48 to 63 ms on 2 rented cores with one visitor after another, and the memory test 0.26 s with 8 visitors. Half a second is where waiting for a tile begins to be felt. |
| **The panel with 500 layers and 200 maps.** | The layers page, the maps page and the dashboard are ready within **1 s** on a desktop, the search palette answers within **300 ms**, each API call behind them within **200 ms**, and none sends more as the installation grows, except by page. | One second keeps the feeling of moving through a program without waiting (the RAIL model); 200 ms is what Core Web Vitals call a good answer to an action. |
| **An upload of 1 GB.** | The file uploads and becomes a layer; the worker stays under **1.5 GB**, half its limit of 3 GB; the load takes at most **10 minutes** after the upload; the layer's first tiles come within **2 s**. | M44: 87 MB of GeoJSON loaded in 28 s on 2 rented cores, which makes about 6 minutes for 1 GB. Half the limit leaves room for a second job beside it. |
| **A map with 100 layers.** | The style comes within **200 ms**; the viewer shows the data and the editor is open within **3 s** on a desktop; no request is made once per layer, except for tiles. | 3 s is where people begin to leave a page (the same studies that Core Web Vitals rest on). A hundred layers is far more than a readable map has, so this is the edge, not the usual case. |

## First map on a slow phone

Chromium with a Pixel 7's screen, the processor slowed 4 times, the network of Chrome DevTools' "Slow 4G" (1.6 Mbit/s down, 150 ms, with DevTools' factors: each request waits 0.56 s), nothing cached, through Caddy, which compresses. Five visits each; the middle one, with the fastest and slowest.

| Map | First paint | Data drawn | Requests | Transferred |
|---|---|---|---|---|
| One vector layer, before the fix | 4.7 s (4.7 to 4.8) | 7.5 s (7.4 to 7.6) | 26 | 664 KB |
| One vector layer | 3.8 s (3.7 to 3.8) | 6.5 s (6.5 to 6.7) | 26 | 664 KB |
| The sample data map, before the fix | 4.7 s (4.7 to 4.7) | 8.7 s (8.6 to 8.9) | 49 | 766 KB |
| The sample data map | 3.7 s (3.7 to 3.8) | 7.7 s (7.7 to 8.0) | 49 | 767 KB |

Where the time goes, for the map with one layer:

| From | To | What happens |
|---|---|---|
| 0 s | 0.6 s | The page, 2 KB. It shows nothing by itself. |
| 0.6 s | 3.7 s | The scripts: MapLibre is 285 KB of the 440 KB, React 69 KB. Nothing is painted before MapLibre is there. |
| 3.7 s | 4.4 s | The map's style, asked for only now. |
| 4.4 s | 6.0 s | MapLibre's worker, 144 KB more, and the slowed processor starting the map. |
| 6.0 s | 6.5 s | The first tiles, and the drawing. |

- **Fixed:** the page learned of MapLibre only after React had come and run, one round of waiting more. A map's page now asks for the viewer's files with the page (`web/src/viewer/preload.ts`). That is the second of each pair of rows: about 0.9 s sooner.
- **Not met, and not a small fix.** 664 KB at this rate are 3.7 s of downloading alone, and two thirds of it is MapLibre with its worker. What would help, from most to least:
  1. Show the map's title and frame before MapLibre is there. The first paint would come at about 1.7 s, when React has run. It needs a small design.
  2. Ask for the style with the page too, not after MapLibre: about 0.6 s sooner for the data. The viewer fetches the style without credentials, so a plain preload link does not match it; the viewer's start has to hand the answer on.
  3. Send the worker's script earlier: up to 1 s for the data, but it competes with MapLibre for the line, so the first paint gets later unless point 1 is done.
  4. Compress the built files once with Brotli at its best setting instead of on every request: MapLibre would be 225 KB instead of 285 KB, and its worker 119 KB instead of 144 KB.
- What the numbers leave out is in "What this does not prove".

```sh
node scripts/speed-test/first-map.mjs
```

## Tiles under load

One layer of 200,704 polygons (87 MB of GeoJSON, the memory test's), read without a pause by 1 to 2,500 visitors at once for 15 seconds a round. Each visitor has an address of its own, as real ones have; the requests go to `karta-app` itself. Two sets of tiles: 400 at zoom 8 to 13, 62 KB each on average before compression, and the 13 tiles of zoom 5 to 7 that show the layer whole, 1.4 MB each.

Zoom 8 to 13:

| Layer | At once | Tiles a second | Half within | 95% within | Failed |
|---|---|---|---|---|---|
| Live | 1 | 26 | 13 ms | 168 ms | none |
| Live | 10 | 138 | 37 ms | 258 ms | none |
| Live | 50 | 141 | 339 ms | 578 ms | none |
| Live | 200 | 148 | 1.5 s | 1.7 s | none |
| Live | 800 | 185 | 6.1 s | 6.3 s | none |
| Live | 2,500 | 153 | 11 s | 16 s | 90,935 answers of 503 |
| Cached | 1 | 430 | 1 ms | 7 ms | none |
| Cached | 10 | 2,225 | 3 ms | 12 ms | none |
| Cached | 50 | 3,079 | 14 ms | 32 ms | none |
| Cached | 200 | 2,515 | 69 ms | 127 ms | none |
| Published | 1 | 685 | 1 ms | 3 ms | none |
| Published | 10 | 2,874 | 3 ms | 6 ms | none |
| Published | 50 | 3,899 | 12 ms | 20 ms | none |
| Published | 200 | 3,640 | 54 ms | 73 ms | none |

The layer seen whole, zoom 5 to 7:

| Layer | At once | Tiles a second | Half within | 95% within | Failed |
|---|---|---|---|---|---|
| Live | 1 | 1 | 0.5 s | 2.2 s | none |
| Live | 10 | 8 | 1.1 s | 3.7 s | none |
| Live | 50 | 10 | 6.5 s | 8.1 s | none |
| Live | 200 | 14 | 14 s | 17 s | 96 answers of 503 |
| Cached | 50 | 211 | 222 ms | 432 ms | none |
| Published | 50 | 1,410 | 36 ms | 58 ms | none |

- **A live tile is a query, and 7 run at a time.** With the default of 10 connections, 7 are for visitors (D-223). From 10 visitors at once, all 7 were busy and PostgreSQL used 7 cores; more visitors only wait longer. About 140 to 185 live tiles a second was all this machine gave, at any load. `KARTA_DB_POOL_MAX` raises it where PostgreSQL has cores to spare.
- **The 503 "too busy" answers** come when a request has waited 15 seconds for its turn, or when 2,000 wait already. For ordinary tiles that began between 800 and 2,500 at once; for the heavy tiles of the whole layer, between 50 and 200. Below that, nothing failed: the queue made everyone wait in order. From one address (all visitors behind one proxy, through Caddy), the times were the same up to 200 at once, and at 800 the answers of 503 began, since one address may have 500 waiting.
- **Cached and published tiles hold the goal with room.** The first reading of a cached layer filled the cache at 716 tiles a second with 10 at once. Cached tiles are read from PostgreSQL and compressed on each request, which took 4.6 cores of `karta-app` at 3,000 tiles a second. Published tiles through `/ogc` took 1.5 cores; a map reads a published file from storage itself, which this did not measure.
- **A dense live layer seen whole is the slow case.** At zoom 5 to 7 a tile holds all 200,704 polygons or a large part of them: 1.4 MB, 2.2 s for one visitor. Cached, the same tiles came in 0.4 s; published, in 58 ms and far smaller, since tippecanoe leaves out what cannot be seen. See "What is left".
- Memory: `karta-app` went from 170 MB to 640 MB at most while it sent the large tiles, PostgreSQL from 330 MB to 620 MB.

```sh
python3 -I scripts/speed-test/data.py /tmp/parcels.geojson 448
node scripts/speed-test/tiles.mjs /tmp/parcels.geojson
node scripts/speed-test/tiles.mjs /tmp/parcels.geojson 15 live 800,2500
SPEED_ONE_ADDRESS=true node scripts/speed-test/tiles.mjs /tmp/parcels.geojson 15 live 50,200,800
```

## Mixed load behind Caddy

Run this in a dedicated checkout with its own Compose project and free loopback ports. It compares one and two app replicas against the same PostgreSQL, RustFS and worker. Use the same image tags, fixture, settings and machine for both runs. The setup uses the published images by default. Set `KARTA_APP_IMAGE` and `KARTA_WORKER_IMAGE` to the locally built images when measuring a checkout.

```sh
export BROWSER_TESTS_PROJECT=karta-speed-mixed
export BROWSER_TESTS_APP_PORT=3360
export BROWSER_TESTS_STORAGE_PORT=9400
python3 -I scripts/speed-test/data.py /tmp/karta-speed-parcels.geojson 448

SPEED_REPLICAS=1 scripts/speed-test/stack.sh up
SPEED_MIXED_REPLICAS=1 node scripts/speed-test/tiles.mjs \
  /tmp/karta-speed-parcels.geojson 15 live,cached,published 50,200 \
  > /tmp/karta-speed-one.md 2> /tmp/karta-speed-one-details.log

SPEED_REPLICAS=2 scripts/speed-test/stack.sh up
SPEED_MIXED_REPLICAS=2 node scripts/speed-test/tiles.mjs \
  /tmp/karta-speed-parcels.geojson 15 live,cached,published 50,200 \
  > /tmp/karta-speed-two.md 2> /tmp/karta-speed-two-details.log

scripts/browser-tests-stack.sh down
```

The benchmark verifies how many app replicas Caddy reaches before loading the fixture. Each round overlaps tile requests with a map save and a PMTiles build for a separate small layer. It samples sign-in across rounds within the existing sign-in budget. The tile table shows throughput, successful request latency and failures. A round stops starting new requests at the time limit and includes the time to drain in its throughput calculation. The detail log records status counts, the upstreams that served tiles, admin timings, publish-job states, and sampled peak connection and CPU counts. Tile traffic comes from a single address as seen by Caddy, like visitors behind a shared gateway. The direct test above still measures many client addresses. A published round measures OGC tile delivery through the app.

For a short check of the harness, generate the fixture with side `25` and use `1 live,cached,published 2` as the trailing arguments. Use the dense fixture and longer rounds to measure capacity. Other containers on the machine can affect the results. Repeat the runs to estimate variability before comparing versions.

Verify recovery separately from the timing runs. The [backup and restore guide](operations.md#restore) covers the database and object storage. The existing `scripts/smoke/backup-roundtrip.py` probe prepares a public map with a published layer and checks that its style and tile still serve after recovery. On the restored test project, start the app with `docker compose up -d --wait --scale karta-app=2 karta-app karta-worker`, then start Caddy and run the probe's `verify` step with the restored test project's `KARTA_ADMIN_EMAIL` and `KARTA_ADMIN_PASSWORD` in the environment.

### First mixed-load run

One local run per topology, with five seconds of new requests per round and a drain afterward. Both used the 200,704-polygon fixture, the app built from `eb0cd72`, and the same cached M47 worker on OrbStack. Other containers were running on the host. These figures verify the workload and give a preliminary comparison.

| Live tiles | At once | One replica p95 | Two replicas p95 | One replica 503s | Two replicas 503s |
|---|---:|---:|---:|---:|---:|
| Zoom 8 to 13 | 50 | 960 ms | 894 ms | 0 | 0 |
| Zoom 8 to 13 | 200 | 2.58 s | 2.31 s | 0 | 0 |
| Zoom 5 to 7 | 50 | 10.87 s | 9.95 s | 0 | 0 |
| Zoom 5 to 7 | 200 | 16.84 s | 18.02 s | 112 | 88 |

p95 covers successful tile responses. Every overload response included `Retry-After`. All sign-ins, map saves and publish jobs in the measured rounds succeeded. The sampled peak number of open app connections rose from 11 to 21. Two replicas served more of the dense overview requests, but the overview still took seconds and p95 among successful responses was higher at the highest load. Use the longer, repeated rounds above before setting capacity or deciding whether shared rate limiting meets its performance gate.

The recovery probe also passed on a fresh two-replica Compose project. It served the original public style and PMTiles tile from the restored database and storage, then ingested a new upload through the restored worker.

## The panel with 500 layers and 200 maps

505 layers (500 of them registered tables of 200 points) and 203 maps of 1 to 5 layers, as an admin in Chromium on a desktop, without throttling. The time is from asking for the page until its list shows; for the search palette, from the last letter typed until the layer is among the results.

| Page | With 105 layers and 43 maps | With 505 layers and 203 maps |
|---|---|---|
| Dashboard | 285 ms at first, then 256 ms | 317 ms, then 257 ms |
| Layers | 250 ms, then 261 ms | 261 ms, then 251 ms |
| Maps | 165 ms, then 238 ms | 243 ms, then 243 ms |
| Search palette | 285 ms | 281 ms |

The calls behind them that could grow with the size, with the size of the answer before compression (all others stayed at 5 to 25 ms and under 3 KB):

| Call | Used by | 105 layers, 43 maps | 505 layers, 203 maps |
|---|---|---|---|
| `GET /api/maps` | Dashboard, Maps, search palette | 20 to 32 ms | 25 to 44 ms, 127 KB |
| `GET /api/layers?limit=50&offset=0&sort=title` | Layers | 34 ms | 31 ms, 60 KB |
| `GET /api/layers?sort=-updated&limit=5` | Dashboard | 34 ms | 48 ms |
| The dashboard's numbers (internal) | Dashboard | 27 ms | 47 ms |
| `GET /api/layers?q=…&limit=5` | Search palette | 31 ms | 40 ms |

- **Met.** No page needed a third of a second, and no call 50 ms.
- **One list is not paged:** `GET /api/maps` sends every map, 0.6 KB each before compression, and three places ask for it. At 200 maps nobody feels it. At a few thousand it would be the panel's largest answer; paging it as the layers are paged is an addition to the API and a change to the Maps page, not done here.
- The lists of layers are paged, but the server still reads every layer and works out who may do what before it cuts the page, which is why the calls for layers and the numbers of the dashboard grow a little.

```sh
node scripts/speed-test/panel.mjs 100 40
node scripts/speed-test/panel.mjs 500 200
```

## An upload of 1 GB

A GeoJSON file of 1,045 MB with 2,528,100 polygons of twelve corners and four attributes, sent as the panel sends it: straight to storage in 66 parts, four at a time.

| Step | Time | Most memory of the worker (limit 3 GB) |
|---|---|---|
| Upload | 4 s | |
| Load into a layer | 46 s | 365 MB |
| Publish to zoom 14 | 214 s | 1,451 MB |

The table took 975 MB in PostgreSQL. The first tiles of the layer, each read once, 6 at a time, as a map does:

| Zoom | Tiles | Live: slowest | Live: largest | Published: slowest | Published: largest |
|---|---|---|---|---|---|
| 5 (the layer whole) | 4 | **failed after 15 s** (2 of 4) | 3.8 MB | 0.13 s | 391 KB |
| 6 | 6 | **failed after 15 s** (2 of 6) | 9.0 MB | 0.03 s | 397 KB |
| 8 | 9 | 2.5 s | 1.4 MB | 0.04 s | 382 KB |
| 10 | 9 | 0.19 s | 110 KB | 0.02 s | 105 KB |
| 12 | 9 | 0.02 s | 11 KB | 0.02 s | 11 KB |
| 14 | 9 | 0.01 s | 1 KB | 0.01 s | 1 KB |

- **The upload and the load are met with room:** an eighth of the worker's limit, and a thirteenth of the time allowed. The upload's 4 s only say that nothing in kartaCMS holds it up: the file never left the machine.
- **The first tiles are not met.** A new layer is live, and its map opens on the whole layer. There a tile would hold a large part of the 2.5 million polygons; the query is stopped after 15 seconds (`KARTA_PUBLIC_QUERY_TIMEOUT_SECONDS`) and the map stays empty until someone zooms in to about zoom 9. Published, every tile came within 0.13 s; publishing took three and a half minutes and stayed under half the worker's limit, just.

```sh
python3 -I scripts/speed-test/data.py /tmp/parcels_1gb.geojson 1590
node scripts/speed-test/upload.mjs /tmp/parcels_1gb.geojson publish
```

## A map with 100 layers

One map with 100 layers, the most a map may have, each a registered table of 200 points. Chromium on a desktop, without throttling, nothing cached; the middle of five visits.

| What | Time | Requests |
|---|---|---|
| The style, `GET /pub/maps/{slug}/style.json` | 3 ms; 107 KB, 13 KB compressed | 1 |
| Viewer, until the data shows | 0.5 s | 128: 104 tiles, 22 files of the viewer, the page and the style |
| Editor, until the data shows | 2.0 s | 245: 104 tiles, 100 times `GET /api/layers/{id}/styles`, 29 files, the page and 11 other calls |

- **Met.** The style is put together from the catalog in memory, with no query.
- **The tiles are one request per layer and tile.** Each layer is a source of its own, so a screen of 100 layers asks for 100 tiles or more at once. Over HTTP/2 or 3, as behind Caddy with a certificate, that is one connection. Over plain HTTP, as measured here, a browser sends 6 at a time.
- **The editor asks for the styles of every layer, one request each,** for the little symbol beside each row. Here that was 100 requests of a few milliseconds. On a slow line it would be felt. One call that gives the styles of all of a map's layers would replace them: an addition to the API, not done here.

```sh
node scripts/speed-test/many-layers.mjs
```

## What was fixed

| What | Before | After |
|---|---|---|
| A map's page asks for the viewer's files with the page, not after React has run | First paint 4.7 s, data 7.5 s (sample map 8.7 s) | First paint 3.8 s, data 6.5 s (sample map 7.7 s) |

## What is left

In the order a visitor or an admin feels it:

1. **A large live layer shows nothing when seen whole.** From some hundred thousand features, the tiles of the low zooms are megabytes and take seconds; from about a million, they fail after 15 seconds. This is the state right after an upload. Suggestions: when a layer is loaded, work out from its count and extent the lowest zoom at which a tile stays under, say, 50,000 features, and set it as the layer's minimum zoom, with a line in the panel that says so and offers Publish; or publish layers above a size by default. Both need a decision.
2. **The first map on a slow phone takes 6.5 s,** against a goal of 4 s. The four steps are under "First map on a slow phone". The first two together would bring the first paint under 2 s and the data to about 6 s; to reach 4 s, MapLibre itself would have to come later than a first picture of the map.
3. **Live tiles stop at about 150 a second** with the default settings on this machine, and at 50 visitors at once 95% took 578 ms, not 500. Cached mode is the answer that exists, and `KARTA_DB_POOL_MAX` the setting. The operations guide could say so with these numbers.
4. **The editor's request per layer** and **the unpaged list of maps**: not felt at the sizes measured. Both are additions to the API.

## What this does not prove

- **Not a real phone, not a real network.** The processor was slowed by Chromium, which slows the page and not MapLibre's worker; the worker's script and the tiles were delayed by the test itself by the same rule as the rest. A real slow phone is likely slower.
- **No basemap.** The maps had the default basemap, which comes from another server; the test refuses every request that leaves the machine. With it, more is downloaded beside the map's own files, and the data may show later.
- **Plain HTTP.** No certificate on a local address, so no HTTP/2 or 3. Pages with many small requests are a little better off behind a certificate.
- **One machine.** The visitors, the browser, PostgreSQL and `karta-app` shared its cores. On a server with fewer cores, the live tiles a second fall with the cores PostgreSQL has.
- **One kind of data.** Polygons of twelve corners with four attributes. Long lines, big polygons or many attributes make larger tiles.
- **Not measured:** the 100-layer map on a slow phone; published tiles read from storage by the map itself; several large uploads at once; weeks of use.

## How to repeat it

```sh
docker compose -f deploy/compose.build.yaml build
export KARTA_APP_IMAGE=kartacms/karta-app:local KARTA_WORKER_IMAGE=kartacms/karta-worker:local
scripts/speed-test/stack.sh up            # the browser tests' stack, with Caddy in front
pnpm --filter @karta/browser-tests exec playwright install chromium
# … the commands under each case …
scripts/browser-tests-stack.sh down
```

The scripts make their own data on the stack and can run again on it. Run one at a time, with nothing else heavy on the machine.
