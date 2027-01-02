# Benchmarks: how much memory kartaCMS needs

Measured twice: on 26 December 2026 on a Mac with memory limits (kartaCMS 0.7.0), and on 1 January 2027 on [rented servers at AWS](#on-a-rented-server) (0.17.0). The question was how small a server can be, not how fast kartaCMS is. For that, see [Speed](speed.md).

**All of it is from versions with Hatchet,** which had a container and a database of its own. From 0.19.0 on the job queue is in Karta's PostgreSQL (D-279). The figures have not been measured again since, so read them as they are: for 0.7.0 and 0.17.0.

## Results on a Mac with memory limits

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
- **Smallest that worked:** 2 GB with swap for everything, 1 GB with swap when PostgreSQL and storage are elsewhere. Everything in 1 GB with swap is not for real use: on a rented server it was very slow, and a job failed once.
- **On a small server, publish large layers.** Published tiles stayed fast on every server we tried, also where tiles from the database took seconds.
- When a job runs out of memory, it is recorded as failed and the worker goes on with the next one. With 1 GB and no swap, `karta-app` itself can be stopped and restarted, so visitors can notice it.

## On a rented server

kartaCMS 0.17.0 on AWS in Singapore: 2 ARM cores that share their processor time with others (`t4g`), 2 GB of swap, files on Amazon S3. `karta-app`, `karta-worker`, Hatchet Lite and Caddy ran on the server. PostgreSQL ran there too, or on the smallest Amazon RDS (`db.t4g.micro`, PostgreSQL 18), which then held Hatchet's data as well.

| | 2 GB (`t4g.small`) | 1 GB (`t4g.micro`) | 1 GB, PostgreSQL on RDS |
|---|---|---|---|
| Memory that the system sees | 1834 MB | 904 MB | 904 MB |
| Most memory used, whole machine | 1483 MB | 772 MB | 718 MB |
| Most swap used | 511 MB | 1066 MB | 688 MB |
| Load 200,704 polygons | 18 s | 33 s; 174 s in an earlier run | 159 s |
| Live tiles, 95% within | 1.7 s | 1.9 s | 20.5 s, 16 answered 503 |
| Cached tiles, second round, 95% within | 0.12 s | 9.4 s | 13.9 s, 1 answered 503 |
| Publish the layer to zoom 14 | 168 s | 639 s | 233 s |
| Published tiles, 95% within | 0.08 s | 0.21 s | 0.08 s |
| Load the 100-megapixel photo, with visitors | 145 s | 746 s; **failed in an earlier run** | 166 s |
| Export to GeoPackage | 5 s | 182 s | 103 s |
| The smoke test (`scripts/prod-smoke.sh`) | 1 min 48 s | 3 min 44 s | 9 min 32 s, **2 checks without an answer in 20 s** |

- **2 GB with swap is enough for everything but the files.** No job and no tile failed.
- **1 GB is too little for everything.** No process was killed, but the server waited for its disk most of the time, because it used so much swap. In the first run, the photo failed because the database didn't answer a short query within 30 seconds.
- **The smallest RDS is too slow for kartaCMS and Hatchet together.** With the 2 GB server and RDS, the smoke test also took over 9 minutes, and one tile answered 503. Hatchet logged timeouts in both cases. We did not test a larger RDS, or one without Hatchet's data.
- Each column is one run of the heavy work, except where an earlier run is named. In that earlier run on 1 GB, the script read its tiles from the wrong layer, so only its load and its photo count. The test's own client ran on the server too and used some 80 MB. Layers from earlier steps were still there in the 1 GB runs.

## Method on the Mac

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

- **The Mac is not a rented server.** Its processor and disk are faster, and swap is as fast as the disk. That is why everything in 1 GB passed on the Mac and struggled at AWS. Servers of other providers differ too.
- **It is not your data.** A larger raster, or a published layer with more features, needs more memory. A larger database wants more for PostgreSQL.
- **It does not compare tile speeds.** The rates changed too much between runs to publish. One difference was clear: live tiles of this dense layer were the slowest, with 95% within 1.1 to 1.5 seconds when PostgreSQL shared the two cores, and within 0.26 seconds when it did not. Cached and published tiles were far faster.
- It does not cover several large jobs at once, many layers, or weeks of use.
