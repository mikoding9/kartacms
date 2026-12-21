# Components inside karta-worker

## Image

One image based on the official GDAL image, with three tools added: tippecanoe (vector PMTiles), spreet (sprite sheets) and build_pbf_glyphs (glyphs). Pin exact versions.

The image has two targets: a dev target, run with the source mounted and auto-reload, and the production image (D-040).

Geospatial work runs as subprocesses (`ogr2ogr`, the GDAL raster tools) that stream between object storage and PostGIS, so data does not pass through Python memory.

## Object storage

Two clients, both configured from the same storage settings: endpoint, bucket, prefix and credentials (D-056).

- **GDAL** reads and writes datasets itself through `/vsis3/`. The worker passes the storage settings to it as GDAL configuration options, and every path is under the prefix.
- **obstore** handles everything else: tool output such as PMTiles, sprites and glyphs, exports, and deleting files. It sits behind one storage module, `karta_worker/storage.py`; nothing else imports it.
  - Large files are uploaded from disk in parts (multipart), without reading them into memory. `get_range(key, start, end)` follows Python slicing: `end` is exclusive.
  - Pre-signed URLs are signed by a second store configured with the public storage URL.
  - The module passes its credentials to obstore explicitly, so stray `AWS_*` variables in the environment cannot change them.
  - `gdal_config()` turns the same settings into GDAL configuration options for `/vsis3/`. They are passed to each tool with `--config`, never through the process environment. FlatGeobuf written to `/vsis3/` needs `-lco TEMPORARY_DIR=<local directory>`, so its spatial-index temporary file stays out of the bucket.

## Task runner

Built on the Hatchet Python SDK. It pulls queued and scheduled tasks, validates payloads against the shared JSON Schema, handles retries and cancellation, and writes status, progress and results to the `jobs` table for every task.

The worker connects to PostgreSQL as the `karta_worker` role (D-047, D-049). That role has:

- read/write on `jobs`, `builds`, `exports` and `tile_cache`;
- INSERT and UPDATE on `layers`, `styles` and `uploads`;
- SELECT on registered user tables;
- DDL only in the `karta_data` schema.

`statement_timeout` is set on each connection from configuration (D-050).

## Catalog writes

The worker writes the catalog rows for what it produces, in the same transaction that completes the job, and sends the NOTIFY on the `karta_catalog` channel that invalidates `karta-app`'s catalog cache (D-049).

- **Ingest**: inserts the layer (private, live mode) and its starting style through the shared SQL function `karta.register_layer(...)` (D-058), and marks the upload done. A re-ingest bumps the layer's revision instead; it comes in a later milestone (D-061).
- **Build**: inserts the `builds` row and swaps `layers.current_build_id`.
- The starting styles, one per geometry type, are JSON files in the shared schemas package, the same files `karta-app` reads.
- After creating a table in `karta_data`, the worker grants SELECT on it to `karta_app` if that role exists (D-050).

## Tasks

| Task | Tool | Reads | Writes | Trigger |
|---|---|---|---|---|
| Vector ingest | GDAL `ogr2ogr` | Upload in storage | New table in `karta_data`, registered as a layer | `karta-app` |
| Vector tile build | tippecanoe | PostGIS layer | PMTiles in storage | `karta-app` |
| Raster processing | GDAL | Uploaded raster | Web Mercator COG, optionally raster PMTiles | `karta-app` |
| Export | GDAL `ogr2ogr` | PostGIS layer | Download file in storage | `karta-app` |
| Tile-cache purge | | Tile cache table | Deletes tiles of old layer revisions and tiles past their layer's maximum age | `karta-app` after a revision bump, and a Hatchet schedule |
| Drop uploaded table | | Layer being deleted | Drops its table in `karta_data` (the worker owns it) | `karta-app`, when a layer made from an upload is deleted |
| Cleanup | | PostgreSQL, to find old files | Deletes superseded builds and expired exports | Hatchet schedule |
| Sprite build | spreet | Uploaded SVG icons | Sprite sheets in storage | `karta-app` |
| Glyph build | build_pbf_glyphs | Uploaded font | Glyph files in storage | `karta-app` |

Notes:

- The purge should collapse bursts of edits into one run per layer (a per-layer concurrency or de-duplication key).
- The scheduled sweep is the safety net for purges that were dropped or never enqueued.
- Vector ingest never creates tables in the user's schemas or in `karta` (D-048).
- Vector ingest (D-059):
  - It accepts GeoPackage, GeoJSON, FlatGeobuf and zipped Shapefile. Only those GDAL drivers may open an upload; VRT and other drivers that reference other files or URLs are refused, network access is off, and each run has a timeout.
  - Each vector table in the file becomes its own layer, from one job.
  - The source SRID is kept. A table without a CRS fails the job, except GeoJSON, which is WGS84.
  - Tables are named from the cleaned file or table name plus a short suffix, such as `rivers_3f9a`. A retry first drops what an earlier attempt of the same job left behind, and a failure drops the partial tables.
- Cleanup deletes a superseded build only after a grace period: 24 hours by default, configurable, and never shorter than the catalog-cache TTL or the signed-URL lifetime (D-052). A `karta-app` replica may still point at the old build until its cache is invalidated, and a signed URL stays valid for its lifetime.
- There are nine tasks in version 1: the eight of D-022 and dropping an uploaded table (D-049).
- Raster processing keeps the original upload for download, and writes a Web Mercator-aligned COG for display.
- Sprite build should produce a high-DPI sheet as well.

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
