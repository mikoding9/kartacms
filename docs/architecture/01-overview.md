# Overview: context, containers and scope

## Level 1: system context

- **Signed-in user** (person): an Admin manages data, layers, styles, maps and people through the admin panel; a Publisher uploads data into their teams and manages those teams' layers (D-169); everyone else works there with what their role and teams allow (D-165).
- **Map clients and apps** (external systems): MapLibre, QGIS and custom apps that request tiles and features.
- **kartaCMS** (the system): an open-source geospatial CMS.

## Level 2: containers

| Container | Kind | Technology | Responsibility |
|---|---|---|---|
| `karta-app` | We build | Hono, React + Vite SPA, Drizzle, better-auth | CMS API on `/api`, OGC Tiles and Features on `/ogc`, public delivery on `/pub`, self-hosted auth, admin SPA on `/` |
| `karta-worker` | We build | Python, GDAL-based image | Ingest, reproject, build PMTiles and COG, exports, sprites, glyphs, cleanup |
| PostgreSQL + PostGIS | Hard dependency | | User tables, the `karta` schema (kartaCMS's own data, jobs, tile cache), the `karta_data` schema (datasets loaded from uploads), the `workhorse` schema (the job queue) |
| S3-compatible storage | Hard dependency | RustFS by default | Uploads, PMTiles, COG, exports, sprite sheets, glyphs |

The job queue is not a container. [Workhorse](https://github.com/stablemates/workhorse) (Apache-2.0) is a library that both containers of ours use, with its tables and functions in the `karta` database (D-279). It hands out the jobs and keeps their limits, retries and schedules.

### Connections

- Signed-in user → `karta-app`: admin panel and `/api`.
- Map clients → `karta-app`: tiles, TileJSON and features on `/ogc`; assembled map styles, sprites, glyphs, the signed-URL redirect and the remote-layer proxy on `/pub`.
- Map clients → storage: range reads of public files, or of private files through a signed URL.
- `karta-app` → PostgreSQL: CRUD on the `karta` schema, `ST_AsMVT`, tile cache, LISTEN for catalog changes. It adds jobs to the queue there. A replica with the role `background` also takes jobs of its own from it: the runs of schedules (D-185). It connects as `karta_app` (D-047).
- `karta-app` → storage: range reads, pre-signed URLs.
- `karta-worker` → PostgreSQL: takes jobs from the queue, loads data into `karta_data`, reads layers, writes job status, and writes the catalog rows for what it produces (layers, starting styles, builds). It connects as `karta_worker`.
- `karta-worker` → storage: reads uploads, writes build artefacts.

Both kartaCMS containers live in one monorepo: pnpm workspaces for the TypeScript side and uv for the worker.

## Layer modes

Each layer is served in one of three modes, chosen per layer.

| Mode | Served from | Use |
|---|---|---|
| Live | PostGIS, `ST_AsMVT` on every request | Data that changes often. The default for a new layer. The only mode with row-level rules. |
| Cached | PostGIS, with tiles kept in an unlogged table keyed by layer revision and rebuilt after a per-layer maximum age | Live data that is read much more than written |
| Published | PMTiles (vector) or COG (raster) in object storage | Data that rarely changes |

Row-level rules apply in live mode only. Switching a layer that has row rules to cached or published removes them, after an explicit confirmation, and fails closed: each affected team loses access unless the admin grants it whole-layer read (D-043, D-055). Only an admin can do it (D-169).

New layers and new maps are private by default (D-054).

## Standards

- **OGC API Tiles**: core, tileset and tilesets list, in the Web Mercator grid, vector tiles as MVT. TileJSON is served too, because MapLibre consumes it.
  - Tile addresses use the OGC order `{tileMatrix}/{tileRow}/{tileCol}`, which is z/y/x.
  - There is one tile endpoint. TileJSON's `tiles` template points at it, written `{z}/{y}/{x}`.
- **OGC API Features**: Part 1 (WGS84 longitude/latitude by default), with other coordinate systems on request (Part 2).
- **COG** for rasters. PMTiles is a kartaCMS extra beside the standard endpoints.
- Run OGC's conformance test suites in CI: OGC API Tiles from Milestone 1, OGC API Features as soon as it exists.
- Style URLs are shaped like the OGC API Styles draft, without claiming conformance.

## Version 1 scope: spatial data publishing

In version 1:

- Register existing PostGIS tables as layers, with metadata
- Upload files, which are loaded into `karta_data` and registered as layers
- Vector layers served live, cached, or as PMTiles
- Raster layers as COG, read directly by the browser
- Remote layers, read directly or through an optional proxy
- Maps: layers arranged on a vector or raster basemap
- MapLibre styles with an editor, sprites and glyphs
- Map preview in the admin panel
- Sharing by map: public, API keys or signed URLs, with a public viewer page
- Exports to download files

Out of version 1:

- Adding or deleting rows in user tables. Their existing features can be changed where the database owner and an admin allow it (D-192).
- Serving WMS and WMTS, and server-rendered map images. Clients that need WMS can run GeoServer or QGIS Server on the same database.
- Tiles in grids other than Web Mercator
- Multi-tenancy, a Helm chart, SLD import and export. One OpenID Connect provider is supported (D-137); several providers or social logins are not.

## Projections

Any coordinate system in. Web Mercator tiles out. Features in WGS84 by default, with other systems on request. Exports in a system the user picks.

For a tile, transform the tile's bounding box into the table's own coordinate system and filter there, so the table's existing spatial index is used; only the matching rows are transformed to Web Mercator.

## Tenancy

Single-tenant: one install serves one organisation and one database. Groups inside it are separated by teams, permissions and map ownership: a person has one of four fixed roles, which say what they may do, and any number of teams, up to 20, which say with which layers and maps (D-165).

A future hosted service starts as one install per customer, and may later share one bucket (a prefix per install). The job queue is in each install's own database. To keep that possible: all configuration from the environment, a storage prefix per install, and no state that assumes a single database.

## Diagram: system context

```mermaid
flowchart LR
  admin["Signed-in user"]
  clients["Map clients and apps<br/>MapLibre, QGIS, custom apps"]
  karta["kartaCMS"]
  admin -->|"manages"| karta
  clients -->|"tiles, features"| karta
```

## Diagram: containers

```mermaid
flowchart LR
  admin["Signed-in user"]
  clients["Map clients and apps"]
  subgraph kartacms["kartaCMS"]
    app["karta-app<br/>Hono + React SPA"]
    worker["karta-worker<br/>Python + GDAL"]
  end
  pg[("PostgreSQL + PostGIS<br/>schemas karta, karta_data,<br/>workhorse: the job queue")]
  s3[("S3-compatible storage<br/>RustFS by default")]
  admin -->|"admin panel, /api"| app
  clients -->|"tiles and features on /ogc, styles and assets on /pub"| app
  clients -->|"range reads"| s3
  app -->|"SQL as karta_app: CRUD, ST_AsMVT, tile cache, LISTEN, adds jobs"| pg
  app -->|"range reads, pre-signed URLs"| s3
  worker -->|"SQL as karta_worker: takes jobs, loads data into karta_data, job status, catalog rows"| pg
  worker -->|"reads uploads, writes builds"| s3
```
