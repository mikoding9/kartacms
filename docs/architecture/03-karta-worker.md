# Components inside karta-worker

## Image

One image based on the official GDAL image, with three tools added: tippecanoe (vector PMTiles), spreet (sprite sheets) and build_pbf_glyphs (glyphs). Pin exact versions.

The image has two targets: a dev target, run with the source mounted and auto-reload, and the production image (D-040).

Pinned versions: tippecanoe 2.79.0, spreet 0.14.0, build_pbf_glyphs 1.5.1. `python -m karta_worker --check-tools` prints each tool's version, the GDAL drivers ingest needs, and the bundled font names.

The image also holds `deploy/fonts/fonts.json` (`KARTA_FONTS_FILE`): the list of bundled fonts, which `glyph_build` needs to refuse clashing names. The fonts themselves are only in the `karta-app` image.

Geospatial work runs as subprocesses (`ogr2ogr`, the GDAL raster tools) that stream between object storage and PostGIS, so data does not pass through Python memory.

## Object storage

Two clients, both configured from the same storage settings: endpoint, bucket, prefix and credentials (D-056).

- **GDAL** reads and writes datasets itself through `/vsis3/`. The worker passes the storage settings to it as GDAL configuration options, and every path is under the prefix.
- **obstore** handles everything else: tool output such as PMTiles, sprites and glyphs, exports, and deleting files. It sits behind one storage module, `karta_worker/storage.py`; nothing else imports it.
  - Large files are uploaded from disk in parts (multipart), without reading them into memory. `get_range(key, start, end)` follows Python slicing: `end` is exclusive.
  - Pre-signed URLs are signed by a second store configured with the public storage URL.
  - The module passes its credentials to obstore explicitly, so stray `AWS_*` variables in the environment cannot change them.
  - `gdal_config()` turns the same settings into GDAL configuration options for `/vsis3/`. They are passed to each tool, never set in the worker's own environment. The ingest task passes the credentials in the tool's process environment and everything else with `--config`, so no secret appears on a command line. FlatGeobuf written to `/vsis3/` needs `-lco TEMPORARY_DIR=<local directory>`, so its spatial-index temporary file stays out of the bucket.

## Task runner

Built on the Hatchet Python SDK. It pulls queued and scheduled tasks, validates payloads against the shared JSON Schema, handles retries and cancellation, and writes status, progress and results to the `jobs` table for every task.

The worker connects to PostgreSQL as the `karta_worker` role (D-047, D-049). That role has:

- read/write on `jobs`, `builds`, `exports` and `tile_cache`;
- INSERT and UPDATE on `layers`, `styles` and `uploads`;
- SELECT and UPDATE on `sprite_sets` and `fonts`, SELECT on `icons`;
- SELECT on registered user tables;
- DDL only in the `karta_data` schema.

`statement_timeout` is set on each connection from configuration (D-050).

- `karta_worker/db.py` opens every connection, as `KARTA_WORKER_DATABASE_URL` (or `KARTA_DATABASE_URL` when that is not set). It adds `-c statement_timeout=…` to the connection options from `KARTA_DB_STATEMENT_TIMEOUT` (default `30s`).
- Loading data gets a longer limit, `KARTA_DB_LOAD_STATEMENT_TIMEOUT` (default `1h`). `ogr2ogr` gets it through `PGOPTIONS`, and its password through `PGPASSWORD`, never on the command line.
- `karta_worker/jobs.py` writes the job record with the guarded updates of the M2 contract:
  - start: `running` and one more attempt, only from `queued` or `running`. No row means the job was cancelled or finished, and the task returns at once.
  - progress: at most every 2 s or 5 %; the row is also checked every 5 s, so a cancel is noticed while a tool runs.
  - complete: in the caller's transaction, after the catalog writes. If the job is no longer `running`, the whole transaction rolls back.
  - fail: a short message for people, without credentials, at most 500 characters.
- The worker never overwrites a `cancelled` job.
- Payloads are validated with the models generated from `packages/schemas/jobs`. All tasks have Hatchet retries off; a retry is a new run started from the API.

## Catalog writes

The worker writes the catalog rows for what it produces, in the same transaction that completes the job, and sends the NOTIFY on the `karta_catalog` channel that invalidates `karta-app`'s catalog cache (D-049).

- **Ingest**: inserts the layer (private, live mode) and its starting style through the shared SQL function `karta.register_layer(...)` (D-058), and marks the upload done. A re-ingest bumps the layer's revision instead; it comes in a later milestone (D-061).
- **Build**: inserts the `builds` row and swaps `layers.current_build_id`.
- **Sprite build**: sets the sprite set's `storage_prefix` and bumps its `revision`. NOTIFY `{"entity": "sprite_set", "id": ..., "action": "update"}`.
- **Glyph build**: sets the font's `name`, `status = 'ready'` and `storage_prefix`. NOTIFY `{"entity": "font", "id": ..., "action": "update"}`.
- The starting styles, one per geometry type, are JSON files in the shared schemas package, the same files `karta-app` reads.
- After creating a table in `karta_data`, the worker grants SELECT on it to `karta_app` if that role exists (D-050).

## Tasks

| Task | Tool | Reads | Writes | Trigger |
|---|---|---|---|---|
| Vector ingest | GDAL `ogr2ogr` | Upload in storage | New table in `karta_data`, registered as a layer | `karta-app` |
| Vector tile build | `ogr2ogr`, tippecanoe | PostGIS layer | PMTiles in storage, a `builds` row, the layer's pointer and mode (D-078) | `karta-app` (Publish) |
| Raster processing | GDAL | Uploaded raster | Web Mercator COG, optionally raster PMTiles | `karta-app` |
| Export | GDAL `ogr2ogr` | PostGIS layer | Download file in storage | `karta-app` |
| Tile-cache purge | | Tile cache table | Deletes tiles of old layer revisions and tiles past their layer's maximum age | `karta-app` after a revision bump, and a Hatchet schedule |
| Drop uploaded table | | Layer being deleted | Drops its table in `karta_data` (the worker owns it) | `karta-app`, when a layer made from an upload is deleted |
| Cleanup | | PostgreSQL and storage, to find old files | Deletes superseded builds and files with no build row after the grace period, and expired exports (D-081) | Hatchet schedule (`KARTA_CLEANUP_CRON`) |
| Sprite build | spreet | Uploaded SVG icons | Sprite sheets in storage | `karta-app` |
| Glyph build | build_pbf_glyphs | Uploaded font | Glyph files in storage | `karta-app` |

Notes:

- Tile-cache purge (D-076):
  - Each run is a job of type `tile_cache_purge`. `karta-app` enqueues one per layer after a cached layer's revision is bumped, when the layer leaves cached mode, and when an admin empties its cache; it skips the enqueue when that layer already has a queued purge. Hatchet runs one purge per layer at a time.
  - A purge deletes tiles of old revisions, tiles past their layer's maximum age, and all tiles of layers that are no longer cached or no longer exist. Emptying a cache deletes all of a layer's tiles. Deletes run in batches of 5,000 rows.
  - The sweep covers all layers on the schedule in `KARTA_TILE_CACHE_SWEEP_CRON` (every 15 minutes by default), writing its own job row. It is the safety net for purges that were never enqueued, and it removes the tiles of deleted layers.
- How the tile-cache purge is built (Milestone 6):
  - Two Hatchet tasks in `tasks/tile_cache_purge.py`. `tile_cache_purge` runs one layer's purge from the job `karta-app` recorded; its concurrency key is `input.layer_id`, one run at a time per layer. `tile_cache_sweep` has no input and runs on the cron in `KARTA_TILE_CACHE_SWEEP_CRON` (`on_crons`; `off` registers no cron, and any other value must have five fields). One sweep runs at a time; a sweep due while one is still running is dropped.
  - The sweep inserts its own `jobs` row (type `tile_cache_purge`, payload `{job_id, scope: "stale"}`, no layer, its Hatchet run id), then runs the same purge over every layer. A sweep is not retried from the API; the next one runs on schedule.
  - Each batch is one statement in its own transaction: it picks at most 5,000 matching rows by `ctid`, deletes them and counts them per layer. The loop ends with the first batch that deletes fewer. A tile stored again meanwhile has a new `ctid`, so it is skipped.
  - Between batches the job row is checked, so a cancel stops the run; tiles already deleted stay deleted. The result is `{deleted, layers}`, the number of tiles and of layers that lost tiles.
  - `scope: "all"` without a layer fails the job. `karta_worker` has only `SELECT` and `DELETE` on `tile_cache`.
- Vector ingest never creates tables in the user's schemas or in `karta` (D-048).
- Vector ingest (D-059):
  - It accepts GeoPackage, GeoJSON, FlatGeobuf and zipped Shapefile. Only those GDAL drivers may open an upload; VRT and other drivers that reference other files or URLs are refused, network access is off, and each run has a timeout.
  - Each vector table in the file becomes its own layer, from one job.
  - The source SRID is kept. A table without a CRS fails the job, except GeoJSON, which is WGS84.
  - Tables are named from the cleaned file or table name plus a short suffix, such as `rivers_3f9a`. A retry first drops what an earlier attempt of the same job left behind, and a failure drops the partial tables.
- How vector ingest is built (Milestone 2):
  - The upload's extension picks the one driver that may open it (`-if`): `.gpkg` GPKG, `.geojson`/`.json` GeoJSON, `.fgb` FlatGeobuf, `.zip` ESRI Shapefile. The driver `ogrinfo` reports must match.
  - A zip is read through `/vsizip//vsis3/`. The worker lists its members with range reads of the zip's central directory, and loads each `.shp` that has its `.shx` and `.dbf`. Member names with `..`, absolute paths or control characters are ignored.
  - Hardening, besides `-if`: `CPL_VSIL_CURL_ALLOWED_FILENAME` is set to the upload's `/vsis3/` path, so GDAL refuses every other remote path, and `/vsicurl/` URLs too. Remote resources may not open local files, SQLite formats may not reach other files, and VRT's Python and raw-file features are off. Each tool has a timeout and is killed with its process group. Its environment is built from scratch, so it never sees `HATCHET_*` or `KARTA_*` variables.
  - `ogr2ogr` writes with COPY into `<data schema>.<table>`: primary key `karta_fid` (bigint), geometry column `geom` with a GiST index, `PROMOTE_TO_MULTI` for everything but points. Tables without a geometry column (GeoPackage attribute tables) are skipped. Then the worker runs `ANALYZE`, so the extent comes from statistics.
  - Table names: the cleaned name plus 4 hex characters from a hash of the job id and the layer's index, so a retry gets the same names. If another table already has a name, the next hash is used.
  - Each table gets a comment, `kartaCMS: loaded from upload <id> by job <id>`. That is how a retry finds what an earlier attempt left: it drops tables with its comment that no layer uses.
  - Progress: 5 % after reading the file, up to 95 % while loading (split by feature count), then 100 % with the completing transaction.
  - On a cancel from the app the worker drops its tables and marks the upload `failed` ("Loading was cancelled."); the job stays `cancelled`. If Hatchet stops the run (its timeout) while the job is still `running`, the worker marks both failed.
  - The whole run is limited by `KARTA_INGEST_TIMEOUT_SECONDS` (default 2 hours), also Hatchet's execution timeout.
- Dropping an uploaded table refuses while a layer still points at it, uses quoted identifiers and `IF EXISTS`, and works only in the data schema.
- Cleanup deletes a superseded build only after a grace period: 24 hours by default, configurable, and never shorter than the catalog-cache TTL or the signed-URL lifetime (D-052). A `karta-app` replica may still point at the old build until its cache is invalidated, and a signed URL stays valid for its lifetime.
- There are nine tasks in version 1: the eight of D-022 and dropping an uploaded table (D-049).
- Raster processing keeps the original upload for download, and writes a Web Mercator-aligned COG for display.
- Sprite build (D-063, Milestone 3):
  - It reads the set's icons and downloads each SVG into a temp dir as `<icon name>.svg`. The name is checked again (`[a-z0-9_-]`, 1 to 64 characters), so no file is written outside that dir.
  - spreet runs twice, `spreet --minify-index-file <dir> <out>/sprite` and the same with `--retina` for `sprite@2x`. Each index must list exactly the set's icons.
  - spreet refuses an empty dir, so a set without icons gets `{}` and a 1x1 transparent PNG at both ratios.
  - The four files go to `sprites/<set id>/builds/<new uuid>/`, and `storage_prefix` is that dir without a trailing slash. Old builds stay for the cleanup task (rule 7).
  - The result is `{revision, icons}`. Hatchet runs one build per set at a time (a concurrency key on the set id), in order, so an older build never replaces a newer one.
  - Timeout 10 minutes. On a failure or cancel the files of that run are deleted.
- Glyph build (D-064, Milestone 3):
  - It downloads the font as `source.ttf` or `source.otf` and runs `build_pbf_glyphs <font dir> <out dir>`.
  - build_pbf_glyphs 1.5.1 names its output dir after the file, not the font. The font-stack name (family and style, such as `Open Sans Semibold`) is read from the PBFs; all 256 ranges must exist and name the same font.
  - The name must not contain characters a font stack cannot carry (comma, slash, backslash, control characters), and has at most 200 characters.
  - Name clashes: a bundled font (from `deploy/fonts/fonts.json`) or another `ready` font with the same name fails the job: `A font named "<name>" already exists.` The unique index on `fonts.name` catches a race between two builds.
  - The ranges go to `fonts/<font id>/builds/<new uuid>/<range>.pbf`, eight uploads at a time. The result is `{name, ranges}`.
  - Any failure sets the font `failed` with the job's message; a font that is already `ready` keeps its build. A corrupt font fails with "The font file could not be read".
  - Timeout 15 minutes.
- spreet and build_pbf_glyphs run like the GDAL tools: a timeout, their own process group, and an environment built from scratch.

## Diagram: components

```mermaid
flowchart TB
  hatchet[["Hatchet Lite<br/>queue and cron schedules"]]
  runner["Task runner<br/>Hatchet Python SDK"]
  subgraph tasks["Tasks"]
    ingest["Vector ingest<br/>ogr2ogr"]
    tiles["Vector tile build<br/>tippecanoe"]
    raster["Raster processing<br/>GDAL"]
    export["Export<br/>ogr2ogr"]
    purge["Tile-cache purge"]
    cleanup["Cleanup"]
    droptable["Drop uploaded table"]
    sprite["Sprite build<br/>spreet"]
    glyph["Glyph build<br/>build_pbf_glyphs"]
  end
  pg[("PostgreSQL + PostGIS")]
  s3[("S3-compatible storage")]
  runner -->|"pulls queued and scheduled tasks"| hatchet
  runner -->|"runs"| tasks
  runner -->|"job status, results, as karta_worker"| pg
  ingest -->|"loads table into karta_data,<br/>inserts layer and starting style"| pg
  tiles -->|"inserts build, swaps current_build_id"| pg
  droptable -->|"drops table in karta_data"| pg
  tiles -->|"reads layer"| pg
  export -->|"reads layer"| pg
  purge -->|"deletes old and expired cached tiles"| pg
  cleanup -->|"finds old files"| pg
  ingest -->|"reads upload"| s3
  tiles -->|"writes PMTiles"| s3
  raster -->|"raster in, COG out"| s3
  export -->|"writes export"| s3
  cleanup -->|"deletes files"| s3
  sprite -->|"icons in, sprites out"| s3
  glyph -->|"font in, glyphs out"| s3
```

## Tests

- Unit tests run anywhere: `uv run pytest`.
- The GDAL, ingest and storage integration tests need the worker image. Compose mounts `apps/karta-worker/tests` into `karta-worker-dev`, and the dev image has pytest:

  ```sh
  docker compose exec -e KARTA_TEST_INGEST=true -e KARTA_TEST_STORAGE=true \
    -e KARTA_TEST_STORAGE_PUBLIC_VIA=http://rustfs:9000 \
    -e KARTA_TEST_ADMIN_DATABASE_URL=postgresql://postgres:<password>@postgres:5432/karta \
    karta-worker-dev pytest -p no:cacheprovider apps/karta-worker/tests
  ```

- The fixtures in `tests/fixtures` are a few KB each; `tests/fixtures/make_fixtures.sh` rebuilds them.
- The sprite and glyph integration tests (`test_assets_integration.py`) use the same flag and need spreet and build_pbf_glyphs. Their fixtures are two small SVG icons and three tiny TrueType fonts written by `tests/fixtures/make_test_fonts.py`: "Karta Test Regular", one named "Noto Sans Regular" for the clash, and a corrupt one.
