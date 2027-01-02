# Components inside karta-worker

## Image

One image based on the official GDAL image, with three tools added: tippecanoe (vector PMTiles), spreet (sprite sheets) and build_pbf_glyphs (glyphs). Pin exact versions.

The image has two targets: a dev target, run with the source mounted and auto-reload, and the production image (D-040).

Pinned versions: tippecanoe 2.79.0, spreet 0.14.0, build_pbf_glyphs 1.5.1. `python -m karta_worker --check-tools` prints each tool's version, the GDAL drivers ingest needs, whether Pillow reads JPEG and WebP, and the bundled font names.

The image also holds `deploy/fonts/fonts.json` (`KARTA_FONTS_FILE`): the list of bundled fonts, which `glyph_build` needs to refuse clashing names. The fonts themselves are only in the `karta-app` image.

Geospatial work runs as subprocesses (`ogr2ogr`, the GDAL raster tools) that stream between object storage and PostGIS, so data does not pass through Python memory.

## Object storage

Two clients, both configured from the same storage settings: endpoint, bucket, prefix and credentials (D-056). The credentials are `KARTA_WORKER_STORAGE_*`, or `KARTA_STORAGE_*` without them; the Compose block passes on only the pair that counts, as `KARTA_STORAGE_*` ([D-221](../decisions/decision-log.md#d-221)).

- **GDAL** reads and writes datasets itself through `/vsis3/`. The worker passes the storage settings to it as GDAL configuration options, and every path is under the prefix.
- **obstore** handles everything else: tool output such as PMTiles, sprites and glyphs, exports, and deleting files. It sits behind one storage module, `karta_worker/storage.py`; nothing else imports it.
  - Large files are uploaded from disk in parts (multipart), without reading them into memory. `get_range(key, start, end)` follows Python slicing: `end` is exclusive.
  - Pre-signed URLs are signed by a second store configured with the public storage URL.
  - The module passes its credentials to obstore explicitly, so stray `AWS_*` variables in the environment cannot change them.
  - `gdal_config()` turns the same settings into GDAL configuration options for `/vsis3/`. They are passed to each tool, never set in the worker's own environment. The ingest task passes the credentials in the tool's process environment and everything else with `--config`, so no secret appears on a command line. FlatGeobuf written to `/vsis3/` needs `-lco TEMPORARY_DIR=<local directory>`, so its spatial-index temporary file stays out of the bucket.
  - A refusal is a `StorageRefused` that names the action and never the key. At the start, `check_storage` (`startup.py`) tries what the worker needs and logs what it may not do; the worker starts all the same.

## Task runner

Built on [Workhorse](https://github.com/stablemates/workhorse), whose queue is in the `karta` database (D-279). `karta_worker/queue.py` and `queue_pool.py` are the only modules that know it. The worker takes queued and scheduled tasks, validates payloads against the shared JSON Schema, handles retries and cancellation, and writes status, progress and results to the `jobs` table for every task.

At start it waits up to two minutes for PostgreSQL (`startup.py`, D-144), so a Compose combination may start it before its database. Then it waits for `karta-app`, which installs and upgrades the queue, however long that takes. A refused password or a missing database stops it at once.

The worker connects to PostgreSQL as the `karta_worker` role (D-047, D-049). That role has:

- read/write on `jobs`, `builds`, `exports` and `tile_cache`;
- INSERT and UPDATE on `layers`, `styles` and `uploads`;
- SELECT, INSERT and DELETE on `permissions`: insert for the team an upload belongs to, on layers it creates only (D-169), delete for a replace that removes what no longer fits (D-117), and UPDATE of `row_filter` for a renamed field (D-178); SELECT on `teams.id`;
- for renamed fields too (D-178): UPDATE of `map_layers.filter`, `maps.revision` and the `before` and `after` of `feature_edits`, with SELECT on what that needs;
- SELECT and UPDATE on `sprite_sets` and `fonts`, SELECT on `icons`;
- SELECT, INSERT, UPDATE and DELETE on `attachments` (D-186): it adds those that come from a zip (D-190);
- SELECT, UPDATE and DELETE on `attachment_imports`, all of these and INSERT on `attachment_import_files`, and DELETE on `uploads`, for the zips (D-190);
- SELECT, INSERT and UPDATE on `recipes`, SELECT, INSERT and DELETE on `recipe_sources`, INSERT on `layer_schedules`, and SELECT and DELETE on `kept_layers`, for layers made from others (D-253). Whether a person may use a layer it asks the function `karta.recipe_may_use`, since it can't read accounts;
- SELECT, INSERT, UPDATE and DELETE on `tools`, for the custom tools it finds (D-260);
- SELECT on registered user tables;
- read/write on the tables of the job queue in `workhorse`, without owning them (D-280);
- DDL only in the `karta_data` schema.

`statement_timeout` is set on each connection from configuration (D-050).

How each task runs is in `packages/schemas/jobs/tasks.json`, which karta-app reads too (D-279): its queue, the key of which only one may run at a time, a limit over all workers, its attempts, and its time. A worker has places for each queue, so quick work never waits behind loads and builds:

| Queue | Tasks | At once in one worker |
|---|---|---|
| `heavy` | Building map tiles, preparing an image, making a layer from others | 2 |
| `loads` | Vector ingest | 8 |
| `light` | Everything else, such as exports, sprites, attachments, purges and the cleanup | 12 |

- **Limits over all workers:** `KARTA_USER_LOAD_CONCURRENCY` (4) of each kind of load (`vector_ingest`, `raster_build`, `recipe_run`) for one person (D-223), `KARTA_EXPORT_CONCURRENCY` (2) exports, and one import of photos. Loads and heavy jobs of several people take turns.
- **How long a job may wait** is checked by karta-app: 24 hours, and 72 for loads, which wait for the person's own earlier ones too (D-215).
- **When a worker dies or falls silent,** another takes its runs after about a minute (at once when it is on the same machine and the process is gone). That costs an attempt. A task has three, so a file that kills the worker stops doing so. The cleanup has one, and the import of photos six.
- **A planned stop costs no attempt.** Short jobs have 1.5 seconds to finish. The others clear away what they made, and go back to the queue for another worker or for the next start. All of it fits in the 10 seconds that Docker gives.
- **While PostgreSQL is away,** a job at work waits for it, 10 minutes at most. When the outage ended the attempt, as in a load whose connection broke, the next attempt begins the job again. Only the last one records a failure.
- **A job that has ended is over for the queue too.** After a task, its row in `jobs` is asked. A failure that the task recorded is not tried again.

- `karta_worker/db.py` opens every connection, as `KARTA_WORKER_DATABASE_URL` (or `KARTA_DATABASE_URL` when that is not set). It adds `-c statement_timeout=…` to the connection options from `KARTA_DB_STATEMENT_TIMEOUT` (default `30s`).
- Loading data gets a longer limit, `KARTA_DB_LOAD_STATEMENT_TIMEOUT` (default `1h`). `ogr2ogr` gets it through `PGOPTIONS`, and its password through `PGPASSWORD`, never on the command line.
- `karta_worker/jobs.py` writes the job record with the guarded updates of the M2 contract:
  - start: `running` and one more attempt, only from `queued` or `running`. No row means the job was cancelled or finished, or belongs to another run, as after a retry, and the task returns at once.
  - progress: at most every 2 s or 5 %; the row is also checked every 5 s, so a cancel is noticed while a tool runs.
    - When the database is slow or away, these checks and writes are tried again every 5 s and the work goes on (D-273). Each gives up after 10 s. After 10 minutes without an answer, the attempt ends. The start and the end of a job wait for the database as long (D-279).
  - complete: in the caller's transaction, after the catalog writes. If the job is no longer `running`, the whole transaction rolls back.
  - fail: a short message for people, without credentials, at most 500 characters.
- The worker never overwrites a `cancelled` job.
- **Only the latest attempt writes to a job** (D-246). The queue gives a run to another worker when the first one was silent for a minute, and the first may still be alive. Each update names the attempt it belongs to, so an old attempt that wakes up finds that the row isn't its own, and stops.
- `karta_worker/job_run.py` holds the life of an attempt for the tasks that make something: start, temporary directory, stop checks, time limit, and the endings. A task says what it does (`work`), what to delete when it ends early (`discard`) and what else must know that it failed (`release`, such as the upload). An attempt deletes only what it made itself, under names that no other attempt uses: a table's name and an export's key hold the attempt's number, and builds have ids of their own.
- Payloads are validated with the models generated from `packages/schemas/jobs`. A retry that a person asks for is a new run, started from the API.

## Catalog writes

The worker writes the catalog rows for what it produces, in the same transaction that completes the job, and sends the NOTIFY on the `karta_catalog` channel that invalidates `karta-app`'s catalog cache (D-049).

- **Ingest**: inserts the layer (private, live mode) and its starting style through the shared SQL function `karta.register_layer(...)` (D-058), and marks the upload done. A **re-ingest** (`layer_id` in the payload, D-116, D-117) loads one table of the new file into a new table, then in one transaction checks it against the layer (geometry family; row rules, feature-id column and time attribute against the new columns, removed only with `allow_dropped_columns`), describes it with `karta.describe_source`, points the layer at it, bumps the revision, and records the old table in `karta.retired_tables` for `cleanup`. For a published layer it also records a `vector_tile_build` and adds its run to the queue in the same transaction, with `add_run` in `karta_worker/queue.py` (D-118, D-279). A raster replace is a `raster_build` with the layer and a new upload: it builds into new keys and swaps the build, as a reprocess does.
- **The upload's team** (`team_id` in the payload of a `vector_ingest` or `raster_build` that makes new layers, D-169): `karta_worker/teams.py` gives it `read`, `export`, `manage` and, for vectors, `write` on each layer the job creates, in the transaction that creates them. It is the only place the worker inserts permission rows, and it never changes or removes one there. If the team is gone by then, the layers are for admins only and the result has `team_gone`. A replace gives nothing.
- **A publisher's replace** has `keep_row_rules` in its payload: when the new data lacks a column that a row rule uses, the job fails and the layer is untouched, even with `allow_dropped_columns` (D-169). A schedule's replace also has `refuse_empty`: it fails when the new table has no rows and the old one has some (D-176).
- **A replace of a layer with attachments** fails with their number and leaves the layer as it was, unless the payload has `drop_attachments` (D-186). It counts them in the swap's transaction, under the layer's lock, which adding one takes too. With `drop_attachments` all of the layer's attachments are marked deleted, by whoever started the job, and the result has `attachments_removed`. `karta_worker/attachments.py` says which attachments are a layer's own and count; the server has the same rule. One whose file hasn't come 15 minutes after it was added, when its upload address ends, doesn't count.
- **Build**: inserts the `builds` row, marks the previous build superseded, and sets `layers.current_build_id` and `mode = 'published'`, without bumping the revision. A vector build also records `source_table`, the table it read, which may no longer be the layer's when a replace came between (D-186). NOTIFY `{"entity": "layer", "id": ..., "action": "update"}` (D-078).
- **Recipe** (`recipe_run`, D-253): registers the new layer with its style, permissions, recipe, sources and schedule, or swaps the table of the layer that is there as a re-ingest does. See the [notes](#tasks).
- **Empty layer** (`layer_create`, D-179): makes the table in WGS84 with its key, spatial index and grants, and the layer through `karta.register_layer`, with the team's permissions, in one transaction.
- **Field change** (`layer_fields`, D-178): see [below](#field-changes-d-178).
- **Sprite build**: sets the sprite set's `storage_prefix` and bumps its `revision`. NOTIFY `{"entity": "sprite_set", "id": ..., "action": "update"}`.
- **Glyph build**: sets the font's `name`, `status = 'ready'` and `storage_prefix`. NOTIFY `{"entity": "font", "id": ..., "action": "update"}`.
- The starting styles, one per geometry type, are JSON files in the shared schemas package, the same files `karta-app` reads.
- After creating a table in `karta_data`, the worker grants SELECT on it to `karta_app` if that role exists (D-050).
- Before a loaded table becomes a layer, `plain_tables.py` checks that it is a plain one (D-223): no view, trigger, rule, policy, check, inheritance, or default, index or type that runs code. Else the load fails and the reason is in the log. `karta-app` asks the same (`data/plain-tables.ts`) when it reads the catalog and before each edit: such a layer isn't served.
- Temporary files are in `/tmp`, in directories named `karta-…`. A worker removes at its start those that nobody has written to for two days (`temp_files.py`).

## Field changes (D-178)

`tasks/layer_fields.py` adds, renames or removes one column of an uploaded layer's table. One transaction holds the column, everything in the catalogue that names it, the new revision, the NOTIFYs and the end of the job, so a job that fails, is cancelled or dies changes nothing.

- It locks the layer's row first, as feature edits, a replace and every settings change do, and checks everything again that `karta-app` checked. `ALTER TABLE` comes last, because live tiles wait from the moment it asks for the table. The lock is asked for with a one-second `lock_timeout`; when a long read holds the table, the transaction is rolled back and tried again after a pause, for up to ten minutes.
- A build that is queued or running is waited for in the same way, since saving a feature of a published layer starts one.
- **A name that goes to another field takes nothing along.** Exports made under a row rule on a removed field expire, since a download compares rules as text (D-113). Adding a field or renaming one first expires the exports whose rule has the new name, and deletes the values under that name from the edit log. A removed field's values otherwise stay in the edit log.
- An added column is nullable without a default, so no row is rewritten.
- **`field_names.py` lists every place in the catalogue that may name a field**: the layer's attributes, field, search, time and feature-id settings and popup title; styles; map filters; row rules; exports; and the edit log. A test fails when a column of the `karta` schema is in neither that list nor the one of columns that never do. A new column must be put in one of them.
- Styles are rewritten where they read a field: expressions, the older function and filter syntax, and `{name}` in texts. `packages/schemas/rules/fixtures/style_fields.json` holds the cases that both sides are tested with.
- Removing a field leaves styles as they are, as a replace does; the job's result lists those that name it.
- **Attachments** name the feature id column (D-186), so a rename moves them along. Deleted ones may name a column that is gone; when another field takes that name, their `id_column` is emptied, so they can never come back on the wrong features. The server empties it too, when the layer gets another id column.
- A published layer is built again afterwards.

## Tasks

| Task | Tool | Reads | Writes | Trigger |
|---|---|---|---|---|
| Vector ingest | GDAL `ogr2ogr` | Upload in storage | New table in `karta_data`, registered as a layer | `karta-app` |
| Vector tile build | `ogr2ogr`, tippecanoe | PostGIS layer | PMTiles in storage, a `builds` row, the layer's pointer and mode (D-078) | `karta-app` (Publish) |
| Raster processing | GDAL, `pmtiles` | Uploaded raster | Web Mercator COG and raster PMTiles, a `builds` row, the layer (D-102) | `karta-app` (upload, Reprocess) |
| Export | GDAL `ogr2ogr` | PostGIS layer | Download file in storage | `karta-app` |
| Attachment | Pillow | Uploaded photo or PDF | Two WebP versions of a photo in storage, the `attachments` row (D-187) | `karta-app`, when the upload is complete |
| Reading a zip of photos | | Zip in storage | The list of its files, with the names a field may give them (D-190) | `karta-app`, when the zip has arrived |
| Import of photos | Pillow | The same zip, and the feature `karta-app` chose for each file | As for one attachment, many times (D-190) | `karta-app`, when the preview is accepted |
| Tile-cache purge | | Tile cache table | Deletes tiles of old layer revisions and tiles past their layer's maximum age | `karta-app` after a revision bump; the cleanup does it for all layers |
| Recipe | PostGIS, for rasters GDAL, and custom tools (D-260, D-261) | The layers it names, and the original file of a raster | New table in `karta_data`, as a new layer or as the new data of one (D-253) | `karta-app`, when someone asks or a source has changed |
| Empty layer | | | New table in `karta_data`, registered as a layer (D-179) | `karta-app` |
| Field change | | The layer's catalogue rows | One column of its table, and what names it (D-178) | `karta-app` |
| Drop uploaded table | | Layer being deleted | Drops its table in `karta_data` (the worker owns it) | `karta-app`, when a layer made from an upload is deleted |
| Cleanup | | PostgreSQL and storage, to find old files | Deletes superseded builds and files with no build row after the grace period, expired exports, icon, sprite and font files nothing points at, and old attachments (D-081, D-157, D-187) | A schedule of the queue (`KARTA_CLEANUP_CRON`) |
| Sprite build | spreet | Uploaded SVG icons | Sprite sheets in storage | `karta-app` |
| Glyph build | build_pbf_glyphs | Uploaded font | Glyph files in storage | `karta-app` |

Notes:

- Recipe (D-253, `tasks/recipe_run.py`, SQL in `recipes.py`):
  - Each step fills an unlogged table in `karta_data`, and the one before is dropped once it was read. A run that ends in any way leaves none behind.
  - The number of features, the size and the time are checked on the way. PostgreSQL's just-in-time compiler is off, and a cancelled job stops its query.
  - Buffers and "near" are measured on the spheroid, in metres. The result is in WGS84. Areas and lines are stored as their Multi types.
  - Features without a shape are left out. Shapes that aren't valid are repaired first, and the job says how many.
  - A join keeps each feature once. What it takes comes from the match with the largest overlap for two layers of areas, otherwise from the nearest; between equals, from the one with the lowest key.
  - The transaction that stores the result locks the sources and asks again whether they are there, have no row rule and are open to the recipe's owner. If not, a layer that exists keeps its data and its recipe is marked as stopped.
  - Errors name the step ("Step 3 (clip): …"), and never a source layer or its fields.
  - The replaced table goes after about 10 minutes: the cleanup drops it, or the next run of the same recipe.
- Raster steps of a recipe (D-261, `recipe_raster.py`):
  - They work on files in the run's temporary folder. What `contours` makes is loaded into the step's table, and then the limits of every step hold.
  - The original upload is read, with the layer's band and nodata value, and written as one band of numbers in which every empty cell is NaN. The disk must have room for 16 bytes a cell, or the run stops before it begins.
  - `gdaldem slope` runs in the file's own grid, or after `gdalwarp` to an equal-area system. Lines come from `gdal_contour`, areas from `gdal raster reclassify` and `polygonize`, numbers for areas from `gdal raster zonal-stats`. GDAL may still change its `gdal raster` commands, and the tests hold what is relied on.
  - Values stay as the file has them. Only a slope takes the band's unit and scale into account.
- Custom tools (D-260):
  - `tool_registry.py` reads the process descriptions of the tools in `KARTA_TOOLS` at the worker's start and every five minutes, and writes the manifests in them to `karta.tools`. Tools that aren't in the setting are deleted there.
  - `tool_client.py` runs one, over OGC API - Processes 1.0 (D-266): it asks for a job with a link to each input, a GeoPackage in WGS84 or a GeoTIFF with one band, asks how far it is every 2 to 10 seconds, fetches the result and deletes the job, however it ends. A busy tool is waited for, two minutes at most, because the run keeps one of the places for heavy tasks; one that is silent for three minutes has failed.
  - `tool_files.py` offers the files of one run to its tool: a listener at a free port of the address that the worker calls the tool from, with a random address for each file. It ends with the run.
  - `tool_process.py` reads the manifest out of a process description, the one place that knows both.
  - `vector_files.py` loads the result with GDAL's GeoPackage driver alone and hardened settings, and checks the layer, its fields and its shapes.

- Tile-cache purge (D-076):
  - Each run is a job of type `tile_cache_purge`. `karta-app` enqueues one per layer after a cached layer's revision is bumped, when the layer leaves cached mode, and when someone who manages it empties its cache; it skips the enqueue when that layer already has a queued purge. The queue runs one purge per layer at a time.
  - A purge deletes tiles of old revisions, tiles past their layer's maximum age, and all tiles of layers that are no longer cached or no longer exist. Emptying a cache deletes all of a layer's tiles. Deletes run in batches of 5,000 rows.
  - The cleanup does the same for all layers every hour (D-247). It is the safety net for purges that were never enqueued, and it removes tiles that expired and those of deleted layers.
- How the tile-cache purge is built (Milestone 6):
  - The task `tile_cache_purge` in `tasks/tile_cache_purge.py` runs one layer's purge from the job `karta-app` recorded; its key is the layer, one run at a time per layer. The cleanup calls the same function, `purge`, without a layer.
  - A job without a layer is a sweep from before D-247. It is not retried.
  - Each batch is one statement in its own transaction: it picks at most 5,000 matching rows by `ctid`, deletes them and counts them per layer. The loop ends with the first batch that deletes fewer. A tile stored again meanwhile has a new `ctid`, so it is skipped.
  - Between batches the job row is checked, so a cancel stops the run; tiles already deleted stay deleted. The result is `{deleted, layers}`, the number of tiles and of layers that lost tiles.
  - `karta_worker` has only `SELECT` and `DELETE` on `tile_cache`.
- How the vector tile build is built (Milestone 7, `tasks/vector_tile_build.py`):
  - The task `vector_tile_build`, in the queue `heavy`, one build per layer at a time. Its time limit is `KARTA_BUILD_TIMEOUT_SECONDS` (default 2 hours, at least 60), also in the queue; the tools stop a minute earlier so the task can record the failure.
  - It checks the layer (a vector layer from a table or an upload) and the zoom range: `min_zoom` is the layer's, and the payload's `max_zoom` must lie between it and `min(layer max zoom, 16)`.
  - Export: one `SELECT` composed with `psycopg.sql` (quoted identifiers only, rule 14), run first with `LIMIT 0` as the worker's role, so a missing grant fails at once with "The worker cannot read <schema>.<table>. The database owner must grant SELECT on it to karta_worker." Then `ogr2ogr -if PostgreSQL -f GeoJSONSeq` writes it to a temp dir, with `PGOPTIONS` adding `TimeZone=UTC` and `DateStyle=ISO` and `-lco AUTODETECT_JSON_STRINGS=NO`. Rows without geometry, or with an empty one, are left out.
  - What goes in matches live tiles: the registered attributes by name; an integer primary key as the feature id (exported as `__karta_fid` and given to tippecanoe with `--use-attribute-for-id`), not repeated as a property; smallint, integer, bigint, real, double precision, boolean and text-like columns with their own type; every other type through its text output (`::text`: numeric `12.50`, dates, uuid, arrays), json and jsonb as their JSON text, timestamps in UTC. The geometry is `ST_Force2D(ST_Transform(geom, 4326))`.
  - tippecanoe: `--layer=<slug> --minimum-zoom=<min> --maximum-zoom=<max> --drop-rate=1 --drop-densest-as-needed --extend-zooms-if-still-dropping --force`, reading in parallel, with `--json-progress` on stderr. Progress: export up to 30 %, tippecanoe up to 90 %, then the upload.
  - The PMTiles v3 header (`karta_worker/pmtiles.py`) gives the zoom range and bounds stored in the `builds` row. With `--extend-zooms-if-still-dropping` the file's maximum zoom can be above the requested one; the row records the file's.
  - The file goes to `builds/<layer id>/<build id>.pmtiles` (a new uuid, rule 7) with multipart upload. The completing transaction locks the layer row, inserts the build, supersedes the previous one, points the layer at the new one with `mode = 'published'`, notifies and completes the job. Result `{build_id, size, min_zoom, max_zoom, features}`.
  - A failure or cancel deletes the uploaded file (best effort) and changes nothing in the catalog; temp files are always removed.
- How the export is built (Milestone 11, `tasks/export.py`, D-097 to D-100):
  - The task `export`, at most `KARTA_EXPORT_CONCURRENCY` (2) at once over all workers, time limit `KARTA_EXPORT_TIMEOUT_SECONDS` (1 hour). The payload names the `exports` row and carries at most two row rules as JSON: the requester's rule and the export's own area and filters (D-098). For someone in several teams the first is the union of the rules of the teams that may export (D-166).
  - `karta_worker/rules.py` compiles the rules with the same meaning as the server's compiler; the shared cases in `packages/schemas/rules/fixtures/row_rules.json` run against PostgreSQL on both sides. Identifiers are `sql.Identifier`; constants are `sql.Literal`, quoted by psycopg with a fixed cast, because `ogr2ogr -sql` takes one finished statement. No SQL comes from the payload.
  - The `SELECT` is the build's (`karta_worker/layer_sql.py`): the chosen registered attributes, the feature id under its own name, `ST_Transform` to the target system in PostGIS. It is checked with `LIMIT 0` for the grant, then counted: above `KARTA_EXPORT_MAX_FEATURES` the job fails with a plain message.
  - `ogr2ogr` writes GeoPackage (with the layer's title and description), GeoJSON (RFC 7946), CSV (`X`,`Y` for points, else WKT), FlatGeobuf, KML, or Shapefile, split per geometry type when the column allows several and zipped. Rows without geometry are kept. A file over `KARTA_EXPORT_MAX_BYTES` fails the job.
  - The file goes to `exports/<export id>/<filename>`, or `…/2-<filename>` for a second attempt (D-246); the completing transaction sets its key, size and feature count. A failure or cancel deletes what was uploaded.
  - Cleanup deletes expired exports (deleting one in the API expires it), exports whose layer or requester is gone, and files under `exports/` with no row after the grace period; never an export whose job is still queued or running.
- How raster processing is built (Milestone 12, `tasks/raster_build.py`, `karta_worker/raster.py`, D-102 to D-106):
  - The task `raster_build`, in the queue `heavy`, one per upload at a time, time limit `KARTA_BUILD_TIMEOUT_SECONDS`. It first checks that free temp space is at least 3 × the upload.
  - Opening: GTiff, COG, JP2OpenJPEG, HFA and AAIGrid only, checked after opening; anything with subdatasets is refused, and so is a VRT, even renamed. A zip must hold exactly one raster; its sidecars (`.prj`, `.aux.xml`) are read. GDAL may read only the one upload object.
  - Inspection (`gdalinfo -json -stats`) and a proposal: RGB(A) Byte or a palette → imagery; one numeric band → data (elevation when the band or file name says so; categorical for one 8-bit band without a colour table, which makes the warp nearest, D-107); otherwise multiband (bands 1–3, percent stretch). Refused above `KARTA_RASTER_MAX_PIXELS`, without georeferencing, or when the system cannot be transformed to Web Mercator.
  - The COG: the COG driver with `TILING_SCHEME=GoogleMapsCompatible`, 256-pixel blocks, overviews, at most `KARTA_RASTER_MAX_ZOOM`. This file is canonical: download and redirect.
  - Data rasters are encoded into 24-bit RGB by `dem_encode.py`, which runs under the image's own Python (GDAL bindings and numpy) in 2048-pixel windows, never the whole raster. Code 0 is nodata, and a gap of 0.1 % of the range separates it from the minimum (D-103).
  - Tiles: GDAL's MBTiles driver, then `gdaladdo` (average for imagery, nearest for palettes and data), then the `pmtiles` package. Below GDAL's lowest level, the worker cuts the remaining levels itself, down to where the raster is 8 pixels across (D-107). Imagery is WebP at quality 90; data and palette tiles are PNG, because the MBTiles driver has no lossless WebP. The format is recorded in `layers.raster.tileFormat`.
  - Both files get new keys, `builds/<layer id>/<build id>.tif` and `.pmtiles`. A new upload's completing transaction creates the layer (published, private), its starting style with the colour stops mapped to the band's values, and the build. A reprocess swaps the build and bumps the revision; it replaces the default style only when the tiles change between pictures and values. Result `{layer_ids, layer_id, build_id, kind}`.
  - A failure or cancel deletes both files and changes nothing.
- Since Milestone 16 the cleanup also drops tables a re-ingest retired (`karta.retired_tables`), once they are older than the grace period and no layer points at them (D-117). Those of a layer made by a recipe go after ten minutes, and a run drops the old ones of its own layer first (D-253): every run leaves one, and no signed address points at a table.
- How the cleanup is built (Milestone 7, `tasks/cleanup.py`, D-081):
  - The task `cleanup` on the cron in `KARTA_CLEANUP_CRON` (default `0 * * * *`; `off` for none, any other value must have five fields). How `off` takes effect is under **Schedules** below. One run at a time. It inserts its own job row (type `cleanup`, payload `{job_id}`, no layer) and is not retried from the API.
  - First, superseded builds older than `KARTA_BUILD_GRACE_PERIOD` that no layer points at: the file is deleted, then the row, each in a short step. Then orphaned files: objects under `builds/` named `<layer id>/<build id>.pmtiles` (or `.tif`, Milestone 12) with no `builds` row, whose last-modified time is older than the grace period.
  - All files that nothing points at (builds, exports, pictures, icons, sprites, fonts, attachments) go through one function, `_sweep_files`. It asks what is unused for a batch at once and again right before deleting. Keys of any other shape are logged and kept. A storage error is logged and counted (`build_errors`, `export_errors`, `thumbnail_errors`, `asset_errors`, `attachment_errors`) and the run goes on.
  - Since D-157, files under `sprites/` and `fonts/` that nothing points at: an icon's SVG or a font's source with no row, and the files of a sprite or glyph build that is not the current one. A file goes only when it is older than the grace period, its set or font is gone or has not changed for the grace period (the file's date is when it was built, not when it was replaced), and no `sprite_build` or `glyph_build` of it is queued or running. This is checked per icon, source or build directory, once per listed batch and again right before deleting. The result adds `deleted_asset_files`.
  - Since D-145, a step deletes audit entries older than `KARTA_AUDIT_RETENTION_DAYS` (default 365, 0 keeps them, at most 36 500) in one statement; a run limited to some items skips it. The result adds `deleted_audit_events`.
  - Since D-177, webhook deliveries made more than 30 days ago, except those still to be sent. A run limited to some items skips this too. The result adds `deleted_webhook_deliveries`.
  - Since D-181, the last step treats `karta.feature_edits` as the audit entries, by `KARTA_EDIT_HISTORY_DAYS` (same default and limits). The result adds `deleted_feature_edits`. The worker may delete those rows; it reads and rewrites their `before` and `after` only to keep them true when a field is renamed (D-178).
  - The job row is checked before each item, so a cancel stops the run. Result `{deleted_builds, deleted_orphans, bytes}`, bytes being the sizes of the deleted files.
  - Since Milestone 37, attachments (D-187). Rows go, each with its files first, when they were deleted more than 30 days ago; when their layer is gone or they no longer belong to a feature, after the grace period, which starts at the replace or when the cleanup first sees them; and when they never became ready, 24 hours after their last change, unless a job for them is still open. The row is locked meanwhile, so nobody restores half of one. Then files under `attachments/` that no row points at, also beside those of an attachment in use (such as one sent to an upload's address after the check), older than the grace period and only while no job for that attachment is open. Storage errors are counted and the row stays for the next run. The result adds `deleted_attachments`, `deleted_attachment_files` and `attachment_errors`.
  - Imports of photos (D-190): one that nobody answered for a day goes with its zip, unless a job for it is open; a finished one 30 days after its end, while what it added stays; and a zip that no import waits for, after the grace period. The record of a deleted zip, or of one that never arrived, goes after 8 days: until then `karta-app` deletes a file that comes late. An import that is `importing` but has had no open job for 10 minutes ends as `failed`. The result adds `deleted_attachment_imports` and `ended_attachment_imports`.
  - `KARTA_BUILD_GRACE_PERIOD` takes `<n>s`, `<n>m`, `<n>h`, `<n>d` or plain seconds (default `24h`). The worker refuses to start when it is shorter than `KARTA_CATALOG_TTL_SECONDS` (default 60) or `KARTA_SIGNED_URL_TTL_SECONDS` (default 300, 60 to 3600); Compose passes both to the worker.
  - Last, stored tiles that are expired, of an old revision, or of a layer that isn't cached any more (D-247); the result has `deleted_tiles`. None of them is served. With the cleanup `off` they stay on the disk. Last, so that a slow or failing purge never keeps files from being deleted.
- Vector ingest never creates tables in the user's schemas or in `karta` (D-048).
- Vector ingest (D-059):
  - It accepts GeoPackage, GeoJSON, FlatGeobuf, zipped Shapefile, and since Milestone 17 CSV, KML and KMZ (D-119). Only those GDAL drivers may open an upload; VRT and other drivers that reference other files or URLs are refused, network access is off, and each run has a timeout.
  - Each vector table in the file becomes its own layer, from one job.
  - The source SRID is kept, unless the person chose one: `source_srid` goes before what the file says, for every layer in it and every format but KML (D-281). Without a choice, GeoJSON and CSV that name no system are WGS84.
  - The job fails with `result.problem` `coordinate_system`, and a retry may bring the choice, when a layer names no system, when its system isn't in `spatial_ref_sys`, when coordinates in degrees are beyond ±360.5/±90.5 (±180/±90 for a CSV nobody chose a system for), or when PostGIS can't transform them.
  - Styles from QGIS (D-282): when a GeoPackage has the table `layer_styles`, `qgis_style.py` turns each new layer's style into one of Karta's form, before the transaction that registers the layers. A fault in it means the starting style, never a failed job. `result.styles` says what was copied.
- CSV, KML and KMZ (Milestone 17, D-119):
  - CSV is read with the `CSV` driver and these open options: coordinates from `lon*`/`lng`/`long*`/`x`/`easting` with `lat*`/`y`/`northing`, or WKT from `wkt`/`geom*`/`the_geom`; the coordinate columns are dropped (`KEEP_GEOM_COLUMNS=NO`); types are detected; an empty value is null. No coordinate column fails the job with the names looked for. With the default WGS84, an extent outside ±180/±90 fails the job ("the coordinates look projected"). A WKT column is loaded without `PROMOTE_TO_MULTI`, then narrowed to the one family its rows share (`Point`, `MultiPoint`, `MultiLineString`, `MultiPolygon`), or left `Geometry` when they differ. After the load, rows without a geometry are deleted and counted in the result as `skipped_features`; a file where no row has coordinates fails.
  - KML is read with the read-only `KML` driver, never `LIBKML` (it follows NetworkLinks). Each folder is a table, with `Name` and `Description`; ExtendedData and styling are not read. `-dim XY` drops altitudes.
  - KMZ: the zip's central directory is read as for Shapefiles, and `doc.kml` (or the only `.kml` at the root) is opened through `/vsizip//vsis3/` with the `KML` driver, under the same unzip limit.
  - A CSV's encoding (`karta_worker/text_encoding.py`): GDAL's CSV driver cannot recode (checked in GDAL 3.13), and PostgreSQL takes only UTF-8. Before the probe the worker reads the file from storage in 8 MiB ranges. A byte order mark says UTF-8, UTF-16 or UTF-32; without one, valid UTF-8 is UTF-8; anything else is taken for Windows-1252, as browsers read it, and the result has `read_as: "windows-1252"`, which the panel shows on the job and after a replace. A file that is UTF-8 is read through `/vsis3/` as before. Any other is read once more and written as UTF-8 to a `karta-ingest-…` directory under the worker's temporary files, which GDAL opens in its place, and the task removes it however it ends (a killed worker's is removed at the next start, D-223). No detection library, and nothing to choose in the upload form.
  - Other text that is not UTF-8 (a Shapefile with neither a `.cpg` nor a code page in its `.dbf`, for instance; with one, GDAL recodes it) fails with a message that says to save it as UTF-8.
  - Tables are named from the cleaned file or table name plus a suffix, such as `rivers_3f9a51c07be2`. A retry first drops what an earlier attempt of the same job left behind, and a failure drops the partial tables.
- How vector ingest is built (Milestone 2):
  - The upload's extension picks the one driver that may open it (`-if`): `.gpkg` GPKG, `.geojson`/`.json` GeoJSON, `.fgb` FlatGeobuf, `.zip` ESRI Shapefile, `.csv` CSV, `.kml` and `.kmz` KML. The driver `ogrinfo` reports must match.
  - A zip is read through `/vsizip//vsis3/`. The worker lists its members with range reads of the zip's central directory, and loads each `.shp` that has its `.shx` and `.dbf`. Member names with `..`, absolute paths or control characters are ignored.
  - Hardening, besides `-if`: `CPL_VSIL_CURL_ALLOWED_FILENAME` is set to the upload's `/vsis3/` path, so GDAL refuses every other remote path, and `/vsicurl/` URLs too. Remote resources may not open local files, SQLite formats may not reach other files, and VRT's Python and raw-file features are off. Each tool has a timeout and is killed with its process group. Its environment is built from scratch, so it never sees `KARTA_*` variables.
  - `ogr2ogr` writes with COPY into `<data schema>.<table>`: primary key `karta_fid` (bigint), geometry column `geom` with a GiST index, `PROMOTE_TO_MULTI` for everything but points. Tables without a geometry column (GeoPackage attribute tables) are skipped. Then the worker runs `ANALYZE`, so the extent comes from statistics.
  - Table names: the cleaned name (at most 50 characters) plus 12 hex characters from a hash of the job id, the attempt and the layer's index, so each attempt loads into tables of its own (D-246). If another table already has a name, the next hash is used.
  - Each table gets a comment, `kartaCMS: loaded from upload <id> by job <id>`. That is how a retry finds what an earlier attempt left: it drops tables with its comment that no layer uses, or leaves one that is still held to the cleanup (`karta.retired_tables`).
  - Progress: 5 % after reading the file, up to 95 % while loading (split by feature count), then 100 % with the completing transaction.
  - On a cancel from the app the worker drops its tables and marks the upload `failed` ("Loading was cancelled."); the job stays `cancelled`. If the run's time is over while the job is still `running`, the worker marks both failed.
  - The whole run is limited by `KARTA_INGEST_TIMEOUT_SECONDS` (default 2 hours), also in the queue.
- Dropping an uploaded table refuses while a layer still points at it, uses quoted identifiers and `IF EXISTS`, and works only in the data schema.
- Cleanup deletes a superseded build only after a grace period: 24 hours by default, configurable, and never shorter than the catalog-cache TTL or the signed-URL lifetime (D-052). A `karta-app` replica may still point at the old build until its cache is invalidated, and a signed URL stays valid for its lifetime.
- There are nine tasks in version 1: the eight of D-022 and dropping an uploaded table (D-049).
- Raster processing keeps the original upload for download, and writes a Web Mercator-aligned COG for display.
- Sprite build (D-063, Milestone 3):
  - It reads the set's icons and downloads each SVG into a temp dir as `<icon name>.svg`. The name is checked again (`[a-z0-9_-]`, 1 to 64 characters), so no file is written outside that dir.
  - spreet runs twice, `spreet --minify-index-file <dir> <out>/sprite` and the same with `--retina` for `sprite@2x`. Each index must list exactly the set's icons.
  - spreet refuses an empty dir, so a set without icons gets `{}` and a 1x1 transparent PNG at both ratios.
  - The four files go to `sprites/<set id>/builds/<new uuid>/`, and `storage_prefix` is that dir without a trailing slash. Old builds stay for the cleanup task (rule 7).
  - The result is `{revision, icons}`. The queue runs one build per set at a time (its key is the set), but not always in order. A build of an older revision never replaces a newer one.
  - Timeout 10 minutes. On a failure or cancel the files of that run are deleted.
- Glyph build (D-064, Milestone 3):
  - It downloads the font as `source.ttf` or `source.otf` and runs `build_pbf_glyphs <font dir> <out dir>`.
  - build_pbf_glyphs 1.5.1 names its output dir after the file, not the font. The font-stack name (family and style, such as `Open Sans Semibold`) is read from the PBFs; all 256 ranges must exist and name the same font.
  - The name must not contain characters a font stack cannot carry (comma, slash, backslash, control characters), and has at most 200 characters.
  - Name clashes: a bundled font (from `deploy/fonts/fonts.json`) or another `ready` font with the same name fails the job: `A font named "<name>" already exists.` The unique index on `fonts.name` catches a race between two builds.
  - The ranges go to `fonts/<font id>/builds/<new uuid>/<range>.pbf`, eight uploads at a time. The result is `{name, ranges}`.
  - Any failure sets the font `failed` with the job's message; a font that is already `ready` keeps its build. A corrupt font fails with "The font file could not be read".
  - Timeout 15 minutes.
- Attachments (D-187, Milestone 37, `tasks/attachment_process.py`):
  - It claims the row while it is `pending` or `processing`. When it is gone or done, the job succeeds with `{skipped: true}`.
  - The original is read into a temp file, only when it has exactly the size that `karta-app` checked: its upload address still works for some minutes.
  - The content decides: JPEG (also MPO, two pictures in one file, as phones write), PNG, WebP, or `%PDF-` in the first 1024 bytes. `content_type` is corrected. HEIC, HEIF and AVIF are refused with the hint to save as JPEG. A PDF is not opened.
  - **Pillow runs only in a process of its own**, `python -I -m karta_worker.picture`, with 60 seconds, 0.9 GB of address space, and an environment without secrets. A file that breaks or outlasts the decoder ends that process and is refused. The worker itself never imports Pillow, and starts without it; a test holds that.
  - It opens the file as the one format that was found, and refuses more than 50 megapixels (25 for WebP, with the hint to save as JPEG) from the header, before decoding. Then: at most 2000 pixels on the long side, upright (EXIF), in sRGB (from the picture's own colour profile), saved as WebP, and again at 400 pixels. Never enlarged. Neither version has EXIF, XMP, a profile or a comment.
  - The largest pictures take at most about 3 seconds, and up to 0.5 GB as JPEG, 0.7 GB as PNG and 0.55 GB as WebP, whose decoder holds the picture several times. At most two run at once, over all workers. One may wait six hours for its turn, as someone may add hundreds of photos together.
  - The versions go to `attachments/<layer id>/<attachment id>/large-<job id>-<attempt>.webp` and `small-…`. The bytes that were checked are stored beside them as `original-<job id>-<attempt>.<jpg, png, webp or pdf>`, with the content type that was found. `original_key` moves to that copy, and the uploaded object is deleted after the commit, so nothing sent to the upload's address after the check is ever served. The attempt is in the name because a job can be started twice; the run that ends second deletes only its own files.
  - The completing transaction sets the row `ready`, only while it still waits. Result `{kind, content_type, width, height}`. It has no NOTIFY and no revision: nothing in the catalogue changed.
  - **A refused file is a job that succeeded**, with `{refused: <message>}`: the row is `failed` with the message, and the original is deleted. Only a fault of ours fails the job; then the row is `failed` too, and the original stays until the cleanup.
- Imports of photos (D-190, Milestone 37, `tasks/attachment_import_read.py` and `attachment_import.py`):
  - The zip is read in place, through range requests, by code that trusts none of what its directory says (`untrusted_zip.py`). At most 10 000 files and 16 GB unpacked, counted while reading. A zip refused as a whole is a job that succeeded, with `{refused}`, and an import that `failed` with the message.
  - Each file is held to `KARTA_ATTACHMENT_MAX_BYTES`, and each feature to `KARTA_ATTACHMENTS_PER_FEATURE`, so the worker needs both as `karta-app` has them.
  - Adding uses the code of a single photo. Each file is settled in one short transaction that locks the layer, the import and the job, in this order, and checks that the data is the same, the feature is there, it lacks this content and has room. The file is marked `added` in the same transaction, so an attempt that breaks off is taken up by the next without adding anything twice.
  - One import runs at a time, over all workers. An attempt ends itself before its 8 hours are over, and the queue starts the next, up to 5 times. The same when storage or the database is away: together the attempts bridge about 11 minutes.
  - The names are given as they are written, in NFC; only PostgreSQL lowers them, in `karta-app`'s matching.
  - When an import is over, its zip is deleted and the upload set to `aborted`. The row stays for 8 days, so that a file that comes late is deleted too.
- spreet and build_pbf_glyphs run like the GDAL tools: a timeout, their own process group, and an environment built from scratch.

## Diagram: components

```mermaid
flowchart TB
  runner["Task runner<br/>Workhorse"]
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
    attachment["Attachment<br/>Pillow, in its own process"]
    recipe["Recipe<br/>PostGIS"]
  end
  pg[("PostgreSQL + PostGIS<br/>with the job queue and its schedules")]
  s3[("S3-compatible storage")]
  runner -->|"takes queued and scheduled tasks"| pg
  runner -->|"runs"| tasks
  runner -->|"job status, results, as karta_worker"| pg
  ingest -->|"loads table into karta_data,<br/>inserts layer and starting style"| pg
  recipe -->|"reads layers, writes a table<br/>and its layer"| pg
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
  attachment -->|"photo in, two versions out"| s3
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
- The build tests (`test_build_integration.py`) use the same flags and need tippecanoe; they make their own schema and table, grant them to `karta_worker` as a database owner would, and drop them again. The cleanup tests (`test_cleanup_integration.py`, `test_cleanup_assets_integration.py`) need only PostgreSQL and storage (`KARTA_TEST_ADMIN_DATABASE_URL`, `KARTA_TEST_STORAGE=true`), so they also run on the host, with `.env` and `.env.dev` sourced.
- The attachment tests: `test_picture.py` sends pictures it makes with Pillow through the real child process and needs nothing else; `test_attachments_integration.py` needs what the cleanup tests need.
- The sprite and glyph integration tests (`test_assets_integration.py`) use the same flag and need spreet and build_pbf_glyphs. Their fixtures are two small SVG icons and three tiny TrueType fonts written by `tests/fixtures/make_test_fonts.py`: "Karta Test Regular", one named "Noto Sans Regular" for the clash, and a corrupt one.

## Schedules (D-112)

One task of the worker runs by itself: `cleanup`, at the times in `KARTA_CLEANUP_CRON` (UTC). At start the worker writes its schedule into the queue (`_set_schedules` in `queue.py`):

- a changed expression replaces the old one, and with `off` there is none;
- with `off` it also cancels a cleanup that waits or runs, so that one queued earlier doesn't still happen;
- after a time without a worker, one missed run is made up for, not each.

The change takes effect when a worker starts with the new value. With several workers, start them all with the same values: each one writes the schedule.
