# Benchmarks: how much memory kartaCMS needs

Measured on 26 December 2026 with the released images of kartaCMS 0.7.0. The question was how small a server can be, not how fast kartaCMS is. For that, see [Speed](speed.md).

## Results

| On the small server | Memory for the containers | Swap | Result | Most memory used | Most swap used |
|---|---|---|---|---|---|
| Everything | 3500 MB (a 4 GB server) | none | Every step worked | 1789 MB | |
| Everything | 1600 MB (2 GB) | none | **The photo failed**; the rest worked | the limit | |
| Everything | 1600 MB (2 GB) | 2 GB | Every step worked | 1210 MB | 734 MB |
| Everything | 650 MB (1 GB) | 2 GB | Every step worked | 632 MB | 1482 MB |
| App, worker and Hatchet Lite | 1600 MB (2 GB) | none | Every step worked | 1480 MB | |
| App, worker and Hatchet Lite | 650 MB (1 GB) | none | **Publishing and the photo failed**; karta-app restarted twice | the limit | |
| App, worker and Hatchet Lite | 650 MB (1 GB) | 2 GB | Every step worked | 643 MB | 992 MB |
| App and worker | 1600 MB (2 GB) | none | Every step worked | 1400 MB | |
| App and worker | 650 MB (1 GB) | none | **Publishing and the photo failed**; the rest worked | the limit | |
| App and worker | 650 MB (1 GB) | 2 GB | Every step worked | 645 MB | 990 MB |

"Everything" is `karta-app`, `karta-worker`, PostgreSQL, RustFS, Hatchet Lite and Caddy (`deploy/compose.yaml`). In the other rows, the services not named ran beside the limit, as they would on another machine.

Idle, without swap:

| On the small server | After the start | After the work |
|---|---|---|
| Everything | 583 to 651 MB | 872 to 893 MB (4 GB run) |
| App, worker and Hatchet Lite | 342 to 427 MB | 464 to 488 MB |
| App and worker | 270 to 354 MB | 403 to 423 MB |

## What follows from it

- **Turn swap on.** The heavy jobs, tippecanoe building a published layer and GDAL converting a large raster, need a lot of memory for a short time. With swap, they passed at every size.
- **Recommended:** 4 GB for everything on one server, 2 GB for the app and worker with or without Hatchet Lite.
- **Smallest that worked:** 2 GB with swap for everything, 1 GB with swap when PostgreSQL and storage are elsewhere. Everything in 1 GB with swap worked too, but leaves no room for a larger database.
- When a job runs out of memory, it is recorded as failed and the worker goes on with the next one. With 1 GB and no swap, `karta-app` itself can be stopped and restarted, so visitors can notice it.

## Method

- Docker containers under one shared memory limit (cgroup v2: `memory.max`, `memory.swap.max`) and 2 processor cores (`cpu.max`), on an Apple M4 Mac with OrbStack.
- The limit is lower than the size of the server, to leave room for the operating system. That room, 370 to 600 MB, is an estimate.
- Memory is what the containers use without the page cache, read twice a second.
- The steps, in this order, on a new installation: idle; load 200,704 polygons (GeoJSON, 83 MB); live tiles; cached tiles; publish the layer to zoom 14; published tiles; load a 100-megapixel GeoTIFF (149 MB) while visitors read tiles; export to GeoPackage; idle.
- Tiles were read by 8 visitors at once, 4 during the photo, without a pause between requests: 400 tiles at zoom 8 to 13.
- One run for each row, except the last: a second run of it, with the script below, also passed (628 MB of memory, 823 MB of swap). The other rows come from an earlier version of the script with the same steps.

To repeat a row, with the test data made on the spot:

```sh
scripts/memory-test/run.sh 0.7.0 1600 2048                            # everything, 2 GB with swap
scripts/memory-test/run.sh 0.7.0 650 2048 karta-app karta-worker      # app and worker, 1 GB with swap
```

## What this does not prove

- **It is not a rented server.** A small rented machine has a slower processor and disk, and swap is as fast as the disk. Expect the same work to take longer there.
- **It is not your data.** A larger raster, or a published layer with more features, needs more memory. A larger database wants more for PostgreSQL.
- **It does not compare tile speeds.** The rates changed too much between runs to publish. One difference was clear: live tiles of this dense layer were the slowest, with 95% within 1.1 to 1.5 seconds when PostgreSQL shared the two cores, and within 0.26 seconds when it did not. Cached and published tiles were far faster.
- It does not cover several large jobs at once, many layers, or weeks of use.
