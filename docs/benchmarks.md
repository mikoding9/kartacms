# Benchmarks: how much memory kartaCMS needs

Measured on 2 January 2027 with kartaCMS 0.19.0: on a Mac with memory limits, and on [rented servers](#on-rented-servers) at Hetzner and AWS. The question was how small a server can be, not how fast kartaCMS is. For that, see [Speed](speed.md).

Earlier versions needed more, because they had Hatchet, a job queue with a container and a database of its own. Their figures are in this page's history.

## Results on a Mac with memory limits

| On the small server | Memory for the containers | Swap | Result | Most memory used | Most swap used |
|---|---|---|---|---|---|
| Everything | 3500 MB (a 4 GB server) | none | Every step worked | 1028 MB | |
| Everything | 1600 MB (2 GB) | none | Every step worked | 1038 MB | |
| Everything | 1600 MB (2 GB) | 2 GB | Every step worked | 935 MB | 320 MB |
| Everything | 650 MB (1 GB) | 2 GB | Every step worked | 592 MB | 660 MB |
| App and worker | 1600 MB (2 GB) | none | Every step worked | 932 MB | |
| App and worker | 650 MB (1 GB) | none | **Publishing and the photo failed**; the rest worked | the limit | |
| App and worker | 650 MB (1 GB) | 2 GB | Every step worked | 614 MB | 402 MB |

"Everything" is `karta-app`, `karta-worker`, PostgreSQL, RustFS and Caddy (`deploy/compose.yaml`). In the other rows, the services not named ran beside the limit, as they would on another machine.

Idle, without swap:

| On the small server | After the start | After the work |
|---|---|---|
| Everything | 241 to 328 MB | 479 to 508 MB |
| App and worker | 138 to 235 MB | 264 to 331 MB |

## On rented servers

Three setups. All had 2 GB of swap, and the memory is that of the whole machine, with the operating system and Docker.

- **Everything on one server:** Hetzner CPX12, one shared x86 core, installed as the quick start says, with the files in the included RustFS.
- **PostgreSQL and files elsewhere:** AWS in Singapore, 2 ARM cores that share their processor time with others (`t4g`), files on Amazon S3, PostgreSQL 18 on Amazon RDS. `karta-app`, `karta-worker` and Caddy ran on the server.

| | Everything, 2 GB | RDS and S3, 2 GB (`t4g.small`) | RDS and S3, 1 GB (`t4g.micro`) | The same, smallest RDS |
|---|---|---|---|---|
| Memory of the database | on the server | 2 GB (`db.t4g.small`) | 2 GB (`db.t4g.small`) | 1 GB (`db.t4g.micro`) |
| Memory that the system sees | 1915 MB | 1834 MB | 904 MB | 904 MB |
| Most memory used, whole machine | 1214 MB | 1096 MB | 686 MB | 671 MB |
| Most swap used | 187 MB | 48 MB | 410 MB | 405 MB |
| Load 200,704 polygons | 10 s | 19 s | 32 s | 22 s |
| Live tiles, 95% within | 1.6 s | 1.4 s | 1.4 s | 1.7 s |
| Cached tiles, second round, 95% within | 0.13 s | 0.09 s | 0.14 s | 0.09 s |
| Publish the layer to zoom 14 | 163 s | 139 s | 197 s | 176 s |
| Published tiles, 95% within | 0.07 s | 0.08 s | 0.08 s | 0.08 s |
| Load the 100-megapixel photo, with visitors | 91 s | 138 s | 147 s | 148 s |
| Export to GeoPackage | 3 s | 4 s | 5 s | 8 s |
| The smoke test (`scripts/prod-smoke.sh`) | 1 min 12 s | 1 min 48 s | 1 min 52 s | 3 min 9 s |

- **No job and no tile failed in any of them,** no process was killed, and every check of the smoke test passed.
- **1 GB with swap is enough for the app and the worker.** It was almost as fast as 2 GB. Without swap, the same jobs failed on the Mac.
- **The smallest RDS works, but stalls under load.** During its smoke test the database didn't answer for about 30 seconds, and the test took longer. kartaCMS waited and went on by itself. It allows 78 connections, and kartaCMS held 13 when idle.
- **A database that restarts is not a problem.** We cut every connection in the middle of publishing: the job finished at its first attempt. Changing the size of the RDS restarted PostgreSQL: kartaCMS reconnected by itself.
- Each column is one run. The test's own client ran on the server too (up to 162 MB at Hetzner), so the tile times have no network in them. On the 1 GB server, layers from earlier steps were still there. The smoke tests differ a little: 206 checks at Hetzner, 211 on AWS, where a large upload was added.

## What follows from it

- **Turn swap on.** The heavy jobs, tippecanoe building a published layer and GDAL converting a large raster, need a lot of memory for a short time. With swap, they passed at every size.
- **Recommended:** 4 GB for everything on one server, 2 GB for the app and worker. That leaves room for larger data and for two heavy jobs at once, which these tests don't cover.
- **Smallest that we would use:** 2 GB with swap for everything, 1 GB with swap when PostgreSQL and storage are elsewhere. Everything in 1 GB with swap passed on the Mac only. We have not tried 0.19.0 that way on a rented server, and 0.17.0 was very slow there.
- **On a small server, publish large layers.** Published tiles were fast on every server we tried, also where tiles from the database took more than a second.
- When a job runs out of memory, it is recorded as failed and the worker goes on with the next one.

## Method on the Mac

- Docker containers under one shared memory limit (cgroup v2: `memory.max`, `memory.swap.max`) and 2 processor cores (`cpu.max`), on an Apple M4 Mac with OrbStack.
- The limit is lower than the size of the server, to leave room for the operating system. That room, 370 to 600 MB, is an estimate.
- Memory is what the containers use without the page cache, read twice a second.
- The steps, in this order, on a new installation: idle; load 200,704 polygons (GeoJSON, 83 MB); live tiles; cached tiles; publish the layer to zoom 14; published tiles; load a 100-megapixel GeoTIFF (149 MB) while visitors read tiles; export to GeoPackage; idle.
- Tiles were read by 8 visitors at once, 4 during the photo, without a pause between requests: 400 tiles at zoom 8 to 13.
- One run for each row.

To repeat a row, with the test data made on the spot:

```sh
scripts/memory-test/run.sh 0.19.0 1600 2048                            # everything, 2 GB with swap
scripts/memory-test/run.sh 0.19.0 650 2048 karta-app karta-worker      # app and worker, 1 GB with swap
```

## What this does not prove

- **The Mac is not a rented server.** Its processor and disk are faster, and swap is as fast as the disk. Servers of other providers differ too.
- **It is not your data.** A larger raster, or a published layer with more features, needs more memory. A larger database wants more for PostgreSQL.
- **It does not compare tile speeds.** One difference was clear: live tiles of this dense layer were the slowest, with 95% within about 0.5 seconds on the Mac when PostgreSQL shared the two cores, and within 0.13 to 0.16 seconds when it did not. Cached and published tiles were far faster.
- It does not cover several large jobs at once, many layers, or weeks of use.
