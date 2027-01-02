# Components inside karta-app

One process serves the admin SPA, the CMS API and tiles, and does the background work, unless roles split them. The source is two packages, `server` (Hono) and `web` (React + Vite), each with its own dev server. In production they build into one `karta-app` image.

## Roles

`KARTA_SERVER_ROLE` says what a replica does, so that parts can be scaled apart without a code split. It is `all`, or a list of the other values separated by commas, such as `api,tiles` (D-185).

| Value | Does |
|---|---|
| `tiles` | Serves `/ogc` and `/pub`: everything a map client needs |
| `api` | Serves `/api`, including the tile-token exchange endpoint, and the admin SPA |
| `background` | The long and scheduled work: schedules, webhook messages, clean-up, and the checks for lost jobs, which `api` replicas do too. It answers only `/api/health` and, with a token, `/api/metrics`; any other path is 404 `not_served_by_this_replica` |
| `all` (default) | Everything |

At least one replica must have `background` or `all`. Replicas without it hold no long work, so they can be stopped and scaled at any time.

### Background work (D-185)

`src/background/` has a worker of the job queue (D-279), for what is slow and can fail, and timers, for what only looks whether there is something to do (D-191). One module, `worker.ts`, imports Workhorse's worker; the rest works on an interface, so most tests need no queue.

| Work | Where | When | What |
|---|---|---|---|
| A round | Timer | Every 15 seconds, after "Reload now", and when a schedule's job ends | Settles the runs whose jobs have ended, and adds those that are due to the job queue. After a round that failed, the next comes a minute later |
| `app_schedule_run` | The queue `downloads` | One for each run | Fetches the file and records its replace, refreshes a registered table, or records the run of a recipe (D-253). At most four at once over all replicas, two for the schedules of one person (D-223), and one per host |
| Maps of sample data | Timer | After each round, and when the load of an upload ends | Makes the map of sample data whose load has succeeded (D-219) |
| The clean-up of uploads | Timer | Every 10 minutes | Abandoned uploads, files that arrived late, files of old schedules, earlier files of replaced data, and files that no layer has used for `KARTA_UNUSED_UPLOAD_DAYS` (D-258). One replica at a time, under a lock of its own |

- **Rounds take no lock**: each replica does its own, and a run is claimed in its row, so two rounds at once share what is due and settle a run once. "Reload now" and the end of a job begin a round at once on a replica that does them. Where another replica answers the request, the run starts within 15 seconds.

- **Not in the job queue**: sending webhook messages, and the checks for lost jobs and lost runs, which must notice when a run is gone. They come a minute after the start and then every 10 minutes. The checks run on the replicas with `background` and on those with `api`, one at a time, so that a lost job is noticed also when nothing runs in the background.
- **What is in the queue** holds no address and no host name: a run's input is two ids, the limit per host uses a keyed hash, and the limit per person their id.
- **When a replica stops**, it gives up its downloads and hands the runs back to the queue, without losing an attempt, so that another replica starts them again. It doesn't wait for them.
- **When a replica dies**, the others notice after about a minute without a sign of life, and one of them takes its runs over. That costs an attempt.
- **Every replica stops by itself within 8 seconds** (`src/shutdown.ts`), before Compose would kill it. Event streams end at once, other requests have 5 seconds, and a database that doesn't answer is not waited for.
- **A run that is lost is noticed.** A run without a job that the queue has ended is failed. One that was cancelled in the queue, or waited too long for its turn, is cancelled. One that the queue doesn't know, and that has no outcome, is given back, and the next round starts it again.
- **When PostgreSQL can't be reached**, downloads go on, and the process connects to the queue again by itself. A worker that the outage has ended is replaced by a new one.
- **`GET /api/background`** (admins) answers `{ lastRoundAt, stalled, workerSeenAt, workerStalled }`. A replica writes the time to `karta.background_status` after each round that worked, when the queue's list of workers has one for downloads. So the time proves that the database, the rounds and the worker for downloads work together. `stalled` means that it is more than 5 minutes old; the panel then warns admins. So that the warning doesn't stay up after a pause, `stalled` is false in the first 2 minutes after a replica has started (`started_at`). Only the first start since that time counts: a replica that starts over and over without getting there can't hide that the work stands still. In the same list the replica looks for a `karta-worker`; `workerStalled` means that there has been none for 5 minutes while the rounds go on, and the panel says that jobs wait (D-239).

## Route prefixes

Three prefixes, then the SPA fallback mounted last on `/*` (D-053).

| Prefix | What it holds | Auth |
|---|---|---|
| `/api` | The admin API and the tile-token exchange | Session |
| `/ogc` | Only what the OGC standards define: Tiles, Features, TileJSON beside them, and styles shaped like the OGC API Styles draft | Tile token, API key, or none for public content |
| `/pub` | kartaCMS's own public delivery endpoints: assembled map styles, sprites, glyphs, the signed-URL redirect and the remote-layer proxy | Tile token, API key, or none for public content |

## The SPA fallback and the viewer (D-073)

`src/spa.ts` serves the built web package, mounted last on `/*`.

- `GET /m/<slug>` (no file extension) answers `viewer.html`, the shared map viewer. `/m` and `/m/` alone answer it with status 404; the viewer shows its "not available" page.
- `GET /preview/<draft>` answers `viewer.html` too (D-207), but may not be shown in a frame and is `noindex`.
- Every other client route answers `index.html`, the admin SPA.
- Both pages are `Cache-Control: no-cache`. Hashed files under `/assets/` are cached for a year. A missing file is a 404, never HTML.
- **Content Security Policy** (D-182, `src/csp.ts`), the same for both pages but for framing. There is no setting for it; a reverse proxy can add a stricter one, and the browser then applies both.
  - Scripts: karta-app's own files, and each page's inline scripts (the theme before the first paint, and on the viewer page the one that asks for a map's files with the page) by their hashes. The hashes are worked out at start from the built file, so a changed page needs no change here, and a script that got in with the head tags of D-124 has no hash and doesn't run. No `eval`, plugins, frames or `<base>`; forms go to karta-app only.
  - Pictures and requests: any `http:` or `https:` address, `data:` and `blob:`. Basemaps, remote layers, storage and pictures in popups are wherever people chose, and a site may itself be served over `http:`.
  - Styles: karta-app's files and inline ones, which MapLibre, Base UI and the API reference need. Workers: karta-app and `blob:`.
  - Framing: `viewer.html` sends `frame-ancestors *`, so any site can embed a map. `index.html` sends `frame-ancestors 'none'` and `X-Frame-Options: DENY`, against clickjacking, and `Cross-Origin-Opener-Policy: same-origin`, as the preview does. All pages send `Referrer-Policy: strict-origin-when-cross-origin` (D-223).
  - Other HTML, which is only better-auth's error page, gets a policy without any script. Tiles from the remote proxy are sent with `nosniff`: they are someone else's bytes on the origin that the policy trusts.
  - Vite's dev server sends no policy, so look at a change that loads something new with the built pages (`pnpm build`).
- A build without `viewer.html` answers `/m/*` with a plain 404. In development, Vite's dev server serves both pages instead.

## Request path

Every request to the routes below passes through one **auth and permissions middleware**:

- **Admin sessions** (better-auth) on `/api` and the admin SPA. What each route needs is in one table, `src/auth/requirements.ts` (see [Who may call what](#who-may-call-what-d-171)).
- **On `/ogc` and `/pub`**, with no database round trip (D-044):
  - short-lived signed tile tokens, verified by signature and expiry only;
  - API keys, for third-party clients such as QGIS, resolved through an in-memory cache of key hash → grants;
  - signed URLs;
  - anonymous access for public layers and maps.
- **Admin sessions never go on the tile path.** The admin SPA and the shared map viewer exchange a session or key for a tile token under `/api`, and refresh it before it expires.
- **API keys** are accepted on `/ogc` and `/pub`. Personal keys also work on `/api`, where the guard allows it (D-172); map keys there only get a tile token (D-072).

The middleware identifies the caller, their role and their teams. A role is a set of abilities (`src/auth/roles.ts`), and every check asks for an ability, never for a role's name (D-165). Permission rules are compiled into SQL filters further down.

### Who may call what (D-171)

`src/auth/requirements.ts` has a row for every `/api` route behind the session, and `guardApi` (`src/auth/guard.ts`) applies it, in one place. A route without a row is closed to all but admins: others get `404 route_not_found`, as for a path that doesn't exist (D-220). Admins pass every row; for others a route needs one of:

| Need | Passes | Otherwise |
|---|---|---|
| Signed in | Everyone with a session. The service narrows it: own maps, keys and exports, features by permission | `unauthenticated` (401) |
| An ability | A role that has it; today `manage_layers`, for uploads, jobs and a map's visibility | `ability_required` (403) |
| `manage` on the layer in the path | A Publisher in a team with `manage` on it (D-169) | `manage_required` (403) when they can read the layer, else `layer_not_found` (404) |
| Admin | Admins | `admin_required` (403) |

- **The second check** is in the service. Whatever changes a layer calls `assertManages` (`src/permissions/manage.ts`) first in its transaction: it locks the layer's row, then the person's, then their teams', and reads the role, the memberships and the permissions again. So a right taken away between the two checks either waits for the change or stops it.
- **Only an admin removes a row rule.** `refuseRuleRemoval`, under the same lock, answers `row_rule_admin_only` (403) to a publisher's change that would remove or bypass one, whatever the request allows. It names no team.
- **Lists and answers** ask the same rules in SQL (`src/permissions/managed.ts`) or of the catalog. Layer JSON carries `canManage`, `canMakePublic` and `managedBy` (every managing team for admins, only the caller's own for others). `uploadId` is null for someone who may not open that upload.
- **A test** (`src/auth/matrix.integration.test.ts`) calls every route of the OpenAPI document as each kind of user, against a written table. A route without a row fails it.

## Catalog cache

The tile path reads layer configuration and mode, team permissions and row filters, map membership and visibility from an **in-memory catalog cache**.

- It is invalidated by LISTEN/NOTIFY on catalog changes, with a short TTL (about 60 s) as a safety net.
- LISTEN runs on its own direct connection; it does not work through a transaction-mode pooler. The catalog is read again on that connection, so a request that holds the pool's last one can wait for it (D-223).
- Where correctness depends on the layer revision, it is not taken from the cache: live and cached modes resolve it in the same SQL statement that reads the tile.
- `karta-app` and `karta-worker` both send the NOTIFY in the same transaction as any catalog write (D-049).
- Revocation is therefore bounded, not instant: within the token lifetime (about 5 minutes) at worst, usually seconds.
- The channel is `karta_catalog`. The payload names what changed (`{"entity", "id", "action"}`, entity one of `layer`, `style`, `basemap`, `map`, `api_key`, `user`, `team`, `permission`, `sprite_set`, `font`, ...) for debugging; the cache reloads its whole snapshot on any of them, which is small.
- After a successful change through `/api`, the replica that made it reloads its own catalog at once, so a client can use a map or style it has just saved. Other replicas learn of it by NOTIFY.
- The snapshot holds the layers, every layer's styles, the basemaps, the maps with their ordered layers and visibility, the sprite sets that have a build, and the uploaded fonts that are ready.
- It also holds the API keys that are not revoked, by the SHA-256 of the whole key, with each key user's role, teams and status from the same load. A key write sends NOTIFY `api_key`; a change to a user's role, teams or status sends NOTIFY `user` or `team`.
- Deleting a layer, style or basemap needs no `map` notification of its own. The foreign keys update the maps in the same transaction, and the reload that the delete's own NOTIFY causes picks that up.
- Readers wait for a reload only when the snapshot is invalidated or past its TTL. A notification that arrives during a reload triggers another one, so a write that lands mid-load is never lost.
- If the LISTEN connection drops, the cache reconnects with backoff and reloads, since notifications sent meanwhile are lost. The TTL bounds staleness until then. `/pub/health` reports `"catalog": "listening"` or `"reconnecting"`.
- Settings: `KARTA_CATALOG_TTL_SECONDS` (default 60), and `KARTA_LISTEN_DATABASE_URL` when the main database URL goes through a pooler. Replicas with the `api` role keep no catalog cache.

## Schema registry

Registering a PostGIS table (`POST /api/layers`) reads only the system catalogs and the table's extent; it never alters the table (rule 1).

- Introspection (`GET /api/sources/postgis`) lists tables, partitioned tables, views, materialized views and foreign tables that have a `geometry` column and that `karta_app` can read (USAGE on the schema, SELECT on the table). It skips `karta`, the data schema (upload tables are registered by the worker), and system schemas.
- The geometry column needs an SRID in its type. A table needs a single-column primary key. A view or other relation without one is accepted when the admin names a column with unique values. kartaCMS compares `count(*)` with `count(distinct key)` under a time limit of 3 seconds (`registry/key-check.ts`): at registration a key that repeats is refused (422 `key_not_unique`), at refresh it is a warning (`keyCheck: "repeats"`), and a count that takes too long is reported as `not_checked`.
- Registration captures the feature properties: every column except spatial and binary ones, with their types. The tile path uses this list and never introspects the table. A column added to the table later does not appear in tiles on its own.
- The extent is stored in WGS84: from the planner's statistics when they exist, otherwise by scanning the geometry column, bounded by `statement_timeout` (on timeout the extent is left empty).
- Building the layer row is one SQL function created by a migration, `karta.register_layer(...)` (D-058). `karta-app` calls it when an admin registers a table, and the worker calls it when an ingest completes, so both produce the same rows.
- The slug comes from the title or the table name, with `-2`, `-3` added when taken. One table is registered at most once.
- The layer, its starting style and the default-style pointer are written in one transaction, with the catalog NOTIFY.
- `DELETE /api/layers/:id` by a publisher is for layers made from an upload (`not_uploaded`, 409), with no row rule (`row_rule_admin_only`, 403) and in no one else's map (`layer_in_use`, 409, with how many in `otherMaps`; D-169).
- Deleting a registered table's layer removes kartaCMS's rows only; the table is never touched. Deleting an upload layer removes the layer and its styles with the NOTIFY, and records a `drop_uploaded_table` job in the same transaction. The worker drops the table, and only inside the data schema (D-049).

## Layer modes and the tile cache (D-074 to D-076)

Milestone 6 offers two modes: `live` and `cached`. Milestone 7 adds `published` (see below).

- `PATCH /api/layers/:id` also takes `mode` (`live`, `cached`, `published`) and `cacheMaxAgeSeconds`, for whoever manages the layer, like every layer change (D-169). The layer JSON carries both.
  - `published` answers `use_publish` (400) unless the layer is already published: a build publishes a layer (D-078). `cached` on a layer that is not a vector layer from a table or an upload answers `mode_not_supported` (409).
  - The maximum age is whole seconds from 60 to 2,592,000 (30 days), else `invalid_cache_max_age` (400). Switching to cached keeps the stored maximum age, or sets 1 hour. A maximum age may be set while live; it is kept for later.
  - Neither the mode nor the maximum age bumps the revision: tile contents do not change. A zoom change still does.
- `GET /api/layers/:id/cache` (whoever manages the layer) answers `{ cache: { tiles, bytes, currentTiles, oldest, newest, lastPurge } }`. It is counted from `karta.tile_cache` when asked, under `statement_timeout`; nothing is counted per tile request. `tiles`, `bytes`, `oldest` and `newest` cover every row of the layer, and `bytes` counts the tiles as stored, gzipped; `currentTiles` counts the fresh rows at the current revision (0 when not cached). `lastPurge` is the newest `tile_cache_purge` job of the layer, or null.
- `DELETE /api/layers/:id/cache` empties the layer's cache in any mode: it answers 202 with `{ job }`, a purge with scope `all`, or the one already queued.
- **Purges** are recorded in the transaction of the change and enqueued after it commits, with scope `stale`: when a cached layer's revision is bumped (a zoom change or the refresh action), and when a layer leaves cached mode. None is recorded when a queued purge of the same layer already covers it (a queued `all` covers `stale`), nor when a layer is deleted: the worker's cleanup removes those tiles.
- **The tile path** (`src/tiles/cached.ts`) chooses by the mode in the catalog cache. A cached tile costs one statement that reads the layer's mode, revision and maximum age with the tile stored at that revision (rule 2). A fresh tile is a **hit**: its stored bytes and ETag, or 304 for a matching `If-None-Match` without reading the bytes. No tile (**miss**) or one older than the maximum age (**stale**): it is rendered in one more statement, which reads the revision again, gzipped, and stored in another on the same connection, unless the revision has changed since. Tiles are stored gzipped and sent as they are to clients that accept gzip; the others get them unpacked (D-249). Empty tiles are stored as zero bytes. The stored ETag is the hash of the plain bytes, the same as a live tile's.
  - If the database says the layer is no longer cached (the catalog lagged), the tile is rendered live and not stored. If the layer is gone, the answer is 404.
  - If only storing fails (a role without the grant, say), the rendered tile is served all the same, and the failure is logged once. Render errors are not hidden.
  - Responses for cached layers carry `X-Karta-Cache: hit | miss | stale` on 200, 204 and 304; live tiles carry none. `/ogc` exposes the header through CORS. `Cache-Control` stays `no-cache`.

## Published mode (D-077 to D-081)

A layer is published by a successful `vector_tile_build` job: the worker builds a PMTiles file with tippecanoe and, in the transaction that completes the job, inserts the `builds` row, points `layers.current_build_id` at it, sets `mode = 'published'`, supersedes the previous build and notifies the catalog. A failed or cancelled build changes nothing.

- **Publish**: `POST /api/layers/:id/publish` (whoever manages the layer), body `{ maxZoom? }` or empty. Answers 202 `{ job }`.
  - Only vector layers from a table or an upload: else `mode_not_supported` (409).
  - The maximum zoom defaults to `min(layer.maxZoom, 14)` and must be a whole number with `layer.minZoom <= maxZoom <= min(layer.maxZoom, 16)`: else `invalid_max_zoom` (400). The minimum zoom is the layer's.
  - A `vector_tile_build` of the layer that is still queued is returned instead of a new one; a running one does not block a new one (the queue runs one build per layer at a time). The check runs under a lock on the layer row, so two publishes at once record one job. The job is recorded with `layerId` and `createdBy`.
  - Rebuild is the same call.
- **Builds**: `GET /api/layers/:id/builds` (whoever manages the layer, like the cache statistics) answers `{ builds, currentBuildId, activeJob }`.
  - `builds`: newest first, at most 20, each `{ id, format, size, minZoom, maxZoom, bounds, jobId, createdAt, supersededAt }`.
  - `activeJob`: the newest `vector_tile_build` of the layer that is queued or running; else the newest one if it failed or was cancelled after the newest build was made (so its error can be shown); else null.
- **Leaving published**: `PATCH` with `mode: "live"` or `"cached"` clears `current_build_id`, sets the mode and sets `superseded_at` on the old build, in one transaction. No revision bump. Cached gets its usual maximum age. The worker's cleanup deletes the file after the grace period (D-081).
- The refresh action still bumps the revision but changes no published tiles. Deleting a layer cascades to its build rows; cleanup removes the files.
- **Catalog**: each published layer carries its current build, `{ id, storageKey, format, minZoom, maxZoom, bounds }` (`CachedLayer.build`), loaded with the layers through the pointer. The worker's NOTIFY reloads it like any other catalog change.
- **Tile path** (`src/tiles/pmtiles.ts`): the tile service sends published layers to a small PMTiles v3 reader over the storage module. It reads the header and root directory in one range read of the first 16 KiB, leaf directories and tiles by further range reads, and keeps headers and decoded directories in an LRU keyed by build id and bounded by `KARTA_PMTILES_CACHE_BYTES`; tile bytes are not cached. Nothing per tile touches the database (rule 2).
  - ETag `W/"<build id>-<tile id>"`; a matching `If-None-Match` is answered 304 without reading storage.
  - Gzipped tiles (tippecanoe's default) are sent as stored with `Content-Encoding: gzip` when `Accept-Encoding` accepts gzip, and gunzipped otherwise (also when the header is absent).
  - `Cache-Control` as for the other modes (`no-cache`), `Vary` adds `Accept-Encoding`. `X-Karta-Build: <build id>` replaces `X-Karta-Cache`; `/ogc` exposes it through CORS.
  - A tile absent from the archive inside its zooms: 204. Outside the build's zoom range: 404. Published without a build in the catalog: 404.
- **TileJSON, tileset metadata and assembled styles**: a published layer's `minzoom`, `maxzoom` and `bounds` come from its build, so clients overzoom past it. Tile URLs stay the `/ogc` URLs (D-079).
- **File redirect**: `GET` and `HEAD /pub/layers/:slug/build.pmtiles` check access exactly as the tile route (tokens, keys, `?map=`, public layers; 401 for a bad credential), then answer 302 to a pre-signed GET URL for the public storage host, valid `KARTA_SIGNED_URL_TTL_SECONDS` (300 s by default, 60 to 3600), with `Cache-Control: private, max-age=60`. Unknown, unreadable or not published: 404. `/pub` CORS allows the `Range` header (D-080).
- Settings: `KARTA_SIGNED_URL_TTL_SECONDS` and `KARTA_PMTILES_CACHE_BYTES` (64 MiB by default, at least 1 MiB).
- Jobs: `vector_tile_build` is a normal job (listed, retried and cancelled like an ingest). `cleanup` is a maintenance job, hidden by default like the purge; retrying it answers 409 `not_retryable`.

## Raster layers (D-102 to D-106)

An uploaded raster is always published: the worker's `raster_build` makes a Web Mercator COG and raster PMTiles, and its completing transaction creates the layer or swaps the build.

- **Uploads**: `.tif`, `.tiff`, `.jp2`, `.img` and `.asc` are rasters. A `.zip` is vector unless `POST /api/uploads/:id/complete` says `{kind: "raster"}`; a kind that does not fit the file is `400 invalid_kind`. `GET /api/uploads/settings` lists `vectorExtensions` and `rasterExtensions`.
- **Tiles**, by range from the build's `tilesKey`, as published layers (weak ETag, `no-cache`, 404 outside the zooms):
  - imagery as OGC map tiles, `/ogc/collections/{slug}/map/tiles/WebMercatorQuad/{z}/{y}/{x}`, listed in `/ogc/collections` with `dataType: "map"`;
  - data rasters on `/pub/layers/{slug}/tiles/{z}/{x}/{y}` (the route also serves proxied remote layers), with TileJSON at `/pub/layers/{slug}/tilejson.json` carrying `karta:encoding`. They are not OGC collections.
  - The tile format (WebP, or PNG for data and palettes) comes from `layers.raster.tileFormat` in the catalog.
- **Styles**: imagery gets a `raster` source; data a `raster-dem` source with `encoding: "custom"` and factors from the build. Data layers take `color-relief` (an `interpolate` over `["elevation"]`; MapLibre draws nothing with `step`) and `hillshade`. Map opacity scales `raster-opacity` and `color-relief-opacity`, not hillshade.
- **API**: the layer JSON adds `raster` and `build {tileEncoding, encoding, sizes}`. `POST /api/layers/:id/reprocess {settings}` (whoever manages the layer) checks the settings against the inspection and records a `raster_build`. `GET /api/layers/:id/cog/download` redirects exporters to the COG, named `<slug>.tif`. Exports answer `409 use_cog_download`; mode changes, publish and emptying a cache answer `409 raster_always_published`.

## Uploads and jobs

Routes under `/api` (`src/routes/uploads.ts`, `src/routes/jobs.ts`), for publishers and admins (D-169).

An upload belongs to a team, and is for that team's publishers; one without a team is for admins only (`src/uploads/access.ts`, asked again in each change's transaction). The team gets the layers made from it. Its publishers see the upload, and may delete it when nothing uses it; only the person who started it sends its parts and completes it (`not_your_upload`, 403), while they are still in the team (`not_in_team`, 403).

- `GET /api/uploads/settings`: the size limit, the multipart threshold, the part size and the accepted extensions (`.gpkg`, `.geojson`, `.json`, `.fgb`, `.zip`, and since Milestone 17 `.csv`, `.kml`, `.kmz`; D-119).
- `POST /api/uploads` with `{ filename, size, contentType, teamId? }`. A publisher names one of their teams (`team_required`, 422; `not_in_team`, 403); an admin any team or none (`team_not_found`, 422):
  - up to 64 MiB: one pre-signed PUT URL and the `Content-Type` header the browser must send (signed into the URL, as is the size; `application/octet-stream` when the browser gives none);
  - above 64 MiB: a multipart upload, with the part size and the part count. Parts are 16 MiB, or larger if a file would need more than 10,000.
  - Errors: `file_too_large` (413), `unsupported_format` (415), `empty_file` and `invalid_body` (400).
  - `storage_limit` (409) when the file is more than the person may still store: see [Storage per person](#storage-per-person-d-196).
- `POST /api/uploads/:id/parts` signs up to 100 part URLs per call.
- `POST /api/uploads/:id/complete` completes the multipart upload, checks the object's size with HEAD, marks the upload `uploaded` and records a `vector_ingest` job in one transaction, then enqueues it. A wrong size or missing parts answer `upload_incomplete` (409). A multipart upload whose completed size is wrong is marked failed, because it cannot be resumed. A single file of the wrong size is deleted, and can be sent again.
  - With `replaceLayerId` (and, for vector, `sourceTable` and `allowDroppedColumns`) the job replaces that upload layer's data instead (D-116): `vector_ingest` or `raster_build` with `layer_id`, recorded against the layer. Refused with `layer_not_found` (422, D-111: a reference in the body), `layer_not_replaceable` (409, not an upload layer), `kind_mismatch` (400) or `replace_active` (409, a load or build of the layer is queued or running). A publisher must manage the layer (`manage_required`, 403), and their job carries `keep_row_rules`: a file without a column that a row rule uses fails it, whatever `allowDroppedColumns` says. A replace gives no team anything.
  - With `sourceSrid` (every vector file but KML and KMZ; D-119, D-281) the worker reads the file's coordinates in that coordinate system, whatever the file says; it goes into the payload as `source_srid`. Refused with `invalid_body` (400) for a raster, a KML or a KMZ, and `srid_not_found` (422) when PostGIS does not know the SRID.
- `GET /api/layers/:id/files` (whoever manages the layer): the files the layer's data came from, newest first, with the action (`load`, `replace`, `reprocess`) and which one is current.
- `POST /api/uploads/:id/abort` aborts the multipart upload, or deletes the single object, and marks the upload `aborted`. Whoever started it may do so even after leaving the team.
- `GET /api/uploads` (paged, see [List queries](#list-queries-d-143)) and `GET /api/uploads/:id` (with its jobs and layers): a publisher gets their teams' uploads, with the jobs and layers they may see. `unused=true` lists the stored files that no layer uses and no job reads, and `totalSize` is the bytes of all that match (D-258).
- `GET /api/layers/:id/upload/download` (D-101): the original file, for admins, and for a publisher when it is their team's file and they manage every layer made from it.
- Upload URLs live 1 hour. The storage key is `uploads/<upload id>/<cleaned file name>`: `[A-Za-z0-9._-]` only, no leading dot, at most 100 characters, extension kept. The original name is stored as given and never used as a path.
- The API never returns the storage key, the multipart upload id, a job's payload or the id of its run in the queue.

### When an uploaded file goes (D-156, D-258)

A file is kept so that its data can be loaded again and downloaded. `src/uploads/unused.ts` says what a file that no layer uses is: stored (not `pending`, not `aborted`), named by no layer, read by no queued or running job, not the zip of a photo import, a schedule's file or the sample data, and not an earlier file of a layer that is still there (`earlierUpload`: a load of it into the layer went well). An earlier file is its own state, with its own time stamp (`earlier_since`, beside `unused_since`): the list names its layer and when it goes (`earlierOf`), and it counts as unused only once its layer is deleted.

- **By hand:** `DELETE /api/uploads/:id` deletes the record and then the file, under the row's lock. It refuses while a layer names the file or a job reads it (`upload_in_use`, 409), while it is still being sent, and for an hour after an abort (`upload_pending`, 409). A storage failure rolls the record back.
- **With its layer:** `DELETE /api/layers/:id?deleteUpload=<upload id>`. The panel sends it unless the person unticks the box; without it the file stays. The id is the file the person was shown: after a replace nothing is deleted (`upload_changed`, 409).
- **Never completed:** aborted 24 hours after its last change, 7 days after its start at most (D-155, D-196).
- **Fetched by a schedule:** the present file and the last loaded one before it stay (D-176).
- **After a replace by hand:** the same. `deleteReplaced` finds the stored files that were loaded into a living layer, by the jobs that went well (`jobs.layer_id`, and `result.layer_ids` for a file that made several layers). For each layer, the present file and the newest other one stay. A file goes when it is older than that for every living layer it was loaded into, the load that pushed it out went well longer ago than `KARTA_BUILD_GRACE_PERIOD` (rule 7's period, which karta-app reads for this), and `unused_since` is as old. It is one statement for all files (`replacedUpload`), which reads the succeeded loads once through `jobs_upload_id_idx`: about 9 ms with 100,000 jobs, 3,300 of them loads. Each delete asks it again under the lock, so a round deletes 50 at most.
- **Unused for long:** `deleteUnused` writes `uploads.unused_since` on the first round after a file became unused, and clears it when something uses the file again. With `KARTA_UNUSED_UPLOAD_DAYS`, it deletes a file whose time is older than that, unless one of its jobs changed within those days, so a retried load has its days again. Without the setting it only writes the time.
- Both passes call the same delete as a person, with the condition asked again under the lock, and log one line per file.
- Nothing lists `uploads/` in the bucket: an object without a record is never found.

Jobs (`src/jobs/`):

- Job type = task name in the queue = payload schema name: `noop`, `vector_ingest`, `drop_uploaded_table`, `sprite_build`, `glyph_build`, `tile_cache_purge`, `attachment_process` and others. The payload types come from `@karta/job-types`, generated from the schemas (rule 9).
- A job is inserted as `queued` with its own id in the payload, and its run is added to the queue in the same transaction, which also stores the run's id (`jobs.run_id`, D-279). So there is no job without a run, and no run without a job. What a run needs is in `packages/schemas/jobs/tasks.json`: queue, key, limits, attempts and times.
- **A job is lost** when the queue doesn't have its run, or has ended it, or when it waited longer than `waitSeconds` of its task (24 hours; 72 for loads, D-215). The check marks it failed ("This job was interrupted before it finished. Retry it.", or "This job waited too long for its turn. Retry it."), and frees the upload, export, font, import or attachment that waited for it. It comes a minute after the start of a replica and then every 10 minutes.
- **Loads and heavy jobs take turns.** With several people waiting, one of each comes before the second of anyone: a new job gets the priority of its person's place in the line. Beside that, one person has at most `KARTA_USER_LOAD_CONCURRENCY` of each kind under way (D-223).
- `GET /api/jobs` (paged, sorted and searched as in [List queries](#list-queries-d-143)) and `GET /api/jobs/:id`. Maintenance jobs (`tile_cache_purge`, `cleanup`, `attachment_process`, `attachment_import_read`) are left out unless `maintenance=true`, or `type` names them (D-076). `routine=false` leaves out the successful jobs that aren't news: those nobody started, such as a schedule's (D-176), `attachment_process`, as the form shows each file's state (D-186), and `attachment_import_read` of others: one's own is listed there without `maintenance`, since its preview waits for an answer (D-190). The live events' `routine` says the same for the person listening. A publisher sees the jobs they started and those of layers they manage (`src/jobs/access.ts`, D-169); any other answers `job_not_found` (404). Which teams lost a permission to a replace is left out of the result for them.
- `POST /api/jobs/:id/retry`: only a failed or cancelled job (`job_not_retryable`, 409, otherwise). It resets status, progress, error, result and times, and enqueues a new run. For `vector_ingest` it also puts the upload back to `uploaded`, and takes an optional `{ sourceSrid }`, checked as at the completion, which replaces `source_srid` in the payload (D-281). The panel asks for it when the failed job's `result` has `problem: "coordinate_system"`; `GET /api/coordinate-systems?q=` searches `spatial_ref_sys` for it. A cleanup answers `job_not_retryable` (409): the next one runs on schedule. A publisher retries only what they could start now: they manage the layer, or are still in the team that gets the new layers.
- `POST /api/jobs/:id/cancel`: only a queued or running job (`job_not_cancellable`, 409, otherwise). It marks the job cancelled and cancels the run in one transaction. The worker stands down through its guarded updates. A publisher cancels their own jobs and those of layers they manage.
- Retry and cancel are single guarded `UPDATE ... WHERE status IN (...)` statements, so two at once cannot both succeed.

## Style service

### Stored styles (D-062)

Routes under `/api` (`src/routes/styles.ts`, `src/styles/service.ts`). Whoever reads the layer reads its styles; whoever manages it changes them (D-169).

- `GET /api/layers/:id/styles` lists a layer's styles, the default first, then by name.
- `POST /api/layers/:id/styles` with `{ name, spec? , copyFrom? }` creates one: from the given spec, as a copy of another style of the layer, or from the starting style for the geometry type.
- `GET`, `PATCH` (`{ name?, spec? }`) and `DELETE` on `/api/layers/:id/styles/:styleId`. The default style cannot be deleted (`style_is_default`, 409).
- `POST /api/layers/:id/styles/:styleId/default` makes it the default and answers with the layer.
- A style is `{ "layers": [...], "metadata"?: {...} }`. Its layers have no `source` or `source-layer`. `metadata["karta:editor"]` holds the visual editor's settings, at most 64 KB, stored as given. A style layer's own `metadata` may say `karta:drawing`, the name of its drawing, and `karta:in-legend: false` (D-229): the form writes them, and the legend reads them. `metadata["karta:legend"]` holds the legend's own settings (D-161): `hidden` (only `true`), `title` and `labels` by row key, checked on save. The legend itself is worked out in the browser (D-160).
- Names have 1 to 100 characters and are unique per layer, ignoring case (`style_name_taken`, 409). Writes lock the layer row, so two writes cannot race past the check.
- Validation wraps the style in the full style it would be assembled into (the source `karta:<slug>`, the sprites and the glyph URL) and runs the MapLibre style spec validator. Problems answer `invalid_style` (422), with at most 10 lines like `layers[2].paint.fill-color: ...`.
- Every write is one transaction with the catalog NOTIFY (`entity: "style"`). The layer revision is not bumped: tiles do not change. The style document's ETag changes instead.
- `GET /api/layers/:id/attributes/:name/stats?classes=5` gives the editor the count, the nulls, the 50 most common values and, for numeric types, min, max and class breaks (equal interval and quantile; `classes - 1` edges, `classes` from 2 to 10). It runs in SQL on the source table, with quoted identifiers and the connection's `statement_timeout`. NaN and infinities are left out of the numbers. A timeout answers `stats_timeout` (503); an unknown attribute `attribute_not_found` (404).
- `numeric` columns reach tiles as text (`ST_AsMVT`), so a style comparing them as numbers needs `["to-number", ...]`.

### Assembled styles

`GET /pub/layers/{slug}/style.json` returns a complete MapLibre style: the layer's default style, or `?style=<id>`, over a basemap (D-027, D-028). It answers from the catalog cache, which holds every style of every layer, the basemaps, the built sprite sets and the ready uploaded fonts, so a style request makes no database query.

- Credentials and status codes are the same as for tiles (an unreadable layer is a 404, a bad token a 401). A token given as `?token=` is written into the tile URL in the style; a header token is not. An unknown `?style=` is a 404.
- `?basemap=<id>` picks a basemap, `?basemap=none` leaves it out; otherwise the default basemap.
- A vector basemap's style is fetched and used as the base document: its sprite, glyphs and sources, with relative URLs made absolute. kartaCMS sources and layers are added on top, namespaced `karta:<slug>` and `karta:<slug>:<id>`. A raster basemap becomes a raster layer at the bottom.
- `sprite` is always the multi-sprite array: the basemap's own sprite becomes the entry `default` (an array keeps its entries), then one entry `karta-<set slug>` per built sprite set. With none of either, there is no `sprite`.
- `glyphs`: a vector basemap keeps its own; otherwise kartaCMS's, `/pub/fonts/{fontstack}/{range}.pbf`.
- `metadata["karta:fonts"]` lists the fonts a label can use: with a vector basemap, the fonts its layers use; otherwise the bundled and the ready uploaded fonts.
- The document has a strong ETag (a hash of its bytes) and answers `If-None-Match` with 304.
- Fetched basemap styles are cached in memory for 10 minutes. If a fetch fails, the last good copy is served for up to 24 hours. Failures are remembered for 30 seconds, so a dead basemap does not slow every request. A style that MapLibre would reject is not used.
- When the basemap cannot be had, the style is served without it, and `metadata["karta:basemapStatus"]` says `unavailable`.
- The map is centred on the layer's extent.

### Sprites (D-063)

- `GET /api/sprite-sets`, `POST` (`{ name }`), `PATCH /:id` (rename; the slug stays) and `DELETE /:id` (not the seeded `default`). The slug comes from `karta.slugify(name)`; a taken name or slug is `sprite_set_name_taken` (409).
- `POST /api/sprite-sets/:id/icons` takes `multipart/form-data` with one or more `file` fields (`.svg`, at most 256 KB, at most 100 per request) and an optional `name` for a single file. Otherwise the name comes from the file name: `[a-z0-9_-]`, 1 to 64 characters.
- Every SVG is checked before anything is stored (`src/assets/svg.ts`). It is parsed with a strict XML parser (saxes). The root must be `<svg>` in the SVG namespace. Refused: a DOCTYPE (and so any entity), processing instructions, `script`, `foreignObject`, `image`, embedded documents and media, HTML elements, `on*` attributes, `href` or `xlink:href` that is not a local `#fragment`, `xml:base`, animations of a link, `url(...)` that is not local in any attribute or style, `@import`, `image()` and CSS escapes in styles. Errors: `invalid_svg` (422), `icon_too_large` (413), `icon_name_taken` (409).
- The bytes that pass are stored unchanged at `sprites/<set id>/icons/<icon id>.svg`. The raw SVG is never served publicly.
- Adding, renaming or deleting an icon records a `sprite_build` job in the same transaction and enqueues it after commit. The worker builds the sheets under a new key and bumps the set's revision.
- `GET /pub/sprites/:slug/:revision/sprite{,@2x}.{json,png}` streams the current build from storage. The current revision is cached as immutable; a stale one gets the current build with `no-cache`. An unknown set or one with no build is a 404.

### Glyphs (D-064)

- Bundled fonts (Noto Sans Regular, Bold and Italic) are read from `KARTA_GLYPHS_DIR`, by default `apps/karta-app/server/glyphs` (resolved from `src/` and `dist/` alike): one folder per font, one `<start>-<end>.pbf` per range. A missing folder logs a warning at start; labels then need an uploaded font or a vector basemap.
- `GET /api/fonts` lists the bundled fonts, then the uploaded ones. `POST /api/fonts` takes one `.ttf` or `.otf` file (at most 20 MB; the magic bytes are checked: `00 01 00 00`, `OTTO` or `true`), stores it at `fonts/<font id>/source.<ext>` and starts a `glyph_build` job. The name comes from the file once the job has run. Errors: `font_too_large` (413), `unsupported_font` (415). `DELETE /api/fonts/:id` deletes an uploaded font; its files are left for cleanup.
- `GET /pub/fonts/:fontstack/:range.pbf` serves the first font of the stack that exists, bundled from disk or uploaded and ready from storage. Stacks are not merged. The range must be one of the 256 standard ones (400 otherwise). Cached for a day.

### OGC API Styles shape (D-066)

- `GET /ogc/collections/:id/styles` lists the layer's styles, each with a `stylesheet` link, and the default.
- `GET /ogc/collections/:id/styles/:styleId?f=mapbox` (also without `f`) returns the layer drawn with that style as a MapLibre style, with no basemap, `application/vnd.mapbox.style+json`.
- Collections link to their styles. The conformance declaration adds the Styles `core` and `mapbox-styles` classes. Same credentials as the tiles; read-only.

### Assembled map styles (D-068)

`GET /pub/maps/{slug}/style.json` returns the style of a saved map. It uses the same assembly as the layer style and also answers from the catalog cache.

- Credentials are the same as for the layer style. `canReadMap` in `src/tiles/access.ts` decides (D-071):
  - a public map: anyone;
  - a private map: an admin token, a token or key for the map, or an active admin's personal key.
- An unknown or unreadable map is a 404; a bad token or key a 401.
- Each layer is then checked with `canReadLayer`, with the map as the map it is read through. So a public map shows the private layers it opens (`opened_layer_ids`, D-170) and leaves out any other to a caller who can't read it, and a map token or key sees all of its map.
- Every tile URL carries `?map=<slug>`, next to `?token=` or `?api_key=` when the request had one in its query.
- The basemap: none when the map says so, else the chosen one, else the instance default. `?basemap=<id>|none` overrides it, as on the layer style. A chosen basemap missing from the cache falls back to the default.
- The layers come in the map's order, above the basemap. Each gets its chosen style, else the layer's default, else the starting style. A layer the caller cannot read, or that is not served, is left out.
- A hidden layer stays in the style: each of its style layers gets `layout.visibility: "none"`.
- Opacity other than 1 is multiplied into the opacity paint properties of each style layer (`src/styles/opacity.ts`). A number is multiplied. A zoom `interpolate` or `step` keeps its place and has each output multiplied. Any other expression is wrapped in `["*", expr, opacity]`. A legacy function has its stops multiplied. A missing property is added.
- The view: the saved centre, zoom, bearing and pitch. With no saved view, the style fits the extent of the visible layers, or of all of them when none is visible.
- `name` is the map's title. `metadata` adds `karta:map` (the id), `karta:mapSlug`, `karta:description` (or null), `karta:visibility`, `karta:search` (`features` and `places`: what the viewer's search box offers, D-134, D-135), and `karta:layers`: for each drawn layer its id, slug, title, style layer ids, visibility, opacity, whether it is `searchable` and the `legend` settings of the style drawn (or null), for a viewer's layer switcher. A single layer's style has `karta:layers` too, with one entry.
- A strong ETag and 304, as for the layer style. `Cache-Control` is `public, no-cache` for a public map whose layers are all public or opened by it, else `private, no-cache` with `Vary: Authorization`.
- A raster basemap URL with `{-y}` becomes a TMS source (`scheme: "tms"`), in map and layer styles alike.

### Outbound requests

Every request to a URL an admin typed goes through one guard, `src/net/safe-fetch.ts` (rule 13). Basemap styles use it now, and the remote-layer proxy will too.

- Only http and https, with no credentials in the URL. An https page cannot redirect to http.
- Every address a name resolves to is checked before connecting, on the connection actually made, so DNS rebinding cannot get past it. Loopback, private, link-local, carrier-grade NAT, documentation, multicast and reserved ranges are refused, including IPv4 written in odd forms and IPv4 embedded in IPv6.
- `KARTA_OUTBOUND_ALLOW_PRIVATE=true` allows private addresses for local setups. The cloud metadata addresses stay refused even then.
- Redirects, time (the whole request) and size (after decompression) are limited.
- The geocoder for place search (D-135) goes through it too: 5 s, 1 MiB, 3 redirects.

### Viewer search (D-134, D-135)

- `GET /pub/maps/{slug}/search?q=` (`src/data/search.ts`): the map's layers whose `search_attributes` are still text attributes, read through the map by `layerAccess` as tiles are (row rules compiled in). One item query per layer, with `any` of `contains` as an extra filter: 5 results per layer, 10 layers, `q` 2 to 100 characters, 60 a minute per client address. Each result: the layer, feature id, matched attribute and value, and WGS84 box. `private, no-store`.
- `GET /pub/geocode?q=` (`src/geocode/geocoder.ts`): only with `KARTA_GEOCODER_URL`, else 404 `geocoder_off`. The template's `{query}` and `{lang}` (from `Accept-Language`) are filled in and URL-encoded; the GeoJSON answer of Nominatim, Photon or Pelias becomes `{label, point, bbox}`, 10 at most. Cached in process for 10 minutes; 30 a minute per client address; 502 `geocoder_failed` when the geocoder fails.

## Photos and PDFs on features (D-186, D-187)

`src/attachments/`; the routes are in `src/routes/attachments.ts` and `pub.ts`. A layer has them once `PATCH /api/layers/:id` sets `attachments: { enabled, private }`: uploaded layers with a feature id only, and never beside a schedule that loads a file (`schedule_set`, `attachments_on`). The settings and the attachments bump no revision.

- **Which data a feature is of.** An attachment belongs to a feature of one table, by one id column. `data`, 16 hex digits of a hash of those two, comes with each feature from the item API, and with each layer in an assembled style (`karta:layers[].attachments`, for a caller who gets them). Every request for a feature's attachments sends it back. With another one, a change is `409 data_replaced` and a list is empty.
  - A published layer's style names the table its build was made of, so tiles from before a replace ask for the old data and get nothing. When attachments are turned on over a build that doesn't say, the layer is built again.
  - The style also has `idAttribute`: the attribute that holds the feature's id, or null when it is the id of the tile's own feature.
  - For 2 minutes after a layer's tiles changed to other data, `/pub` gives none, because another replica's catalog may still be behind: after a replace, and after a build of another table (or one that doesn't say) was superseded. An ordinary rebuild pauses nothing.
- **Adding** takes three steps: `POST /api/layers/:id/items/:fid/attachments` records the file and signs an address for 15 minutes; the browser sends the file there; `…/attachments/:aid/complete` checks the exact size and starts an `attachment_process` job. When that job can't start, is lost or is cancelled, the attachment is `failed`, and the person adds the file again: such a job is never retried. One whose file hasn't come when its address ends counts no longer and isn't listed; should the file come after all, `complete` takes it while there is room. Limits: `KARTA_ATTACHMENT_MAX_BYTES` and `KARTA_ATTACHMENTS_PER_FEATURE`; `GET /api/attachments/settings` tells them to anyone signed in, because an editor may not read the upload settings.
- **Changing** (caption, order, delete, restore) starts as an edit of the feature does: the layer's lock, `write` and both row rules. It isn't an edit: no entry in the edit log, but one in the audit log. Deleting hides an attachment; `?forGood=true` deletes its row, then its files. Deleting a feature hides its attachments, and restoring it brings those back.
- **Reading.** Whoever reads the feature gets the ready ones: photos in two sizes without metadata, PDFs as downloads, at signed addresses. Who may edit it also gets the file names, who added each, those still being worked on, and the original.
- **On `/pub`**, `GET /pub/layers/:slug/items/:fid/attachments?data=` and the same through a map (`/pub/maps/:slug/layers/:layerSlug/…`) follow the tiles' access, row rules and the map's filter included. Private ones are only for signed-in people, and their keys, who read the layer themselves. `no-store`; counted with the map searches. The style of a map with a layer whose attachments are private is `private, no-cache`.
- **A replace removes them all**, so it is refused with `409 attachments_lost` and their `count` until the request says `dropAttachments: true`. `GET /api/layers/:id/attachments/summary` tells the number before. A retry of such a replace is refused while there are any, agreed to or not: start a new one. The feature id column can't change while there are any (`attachments_exist`); when it does, the deleted ones lose their `id_column` and can't be restored.
- **An API key** (D-172) can make attachments private, never the other way, and turns them on only where they are private.

**Many at once, from a zip (D-190).** `attachments/imports.ts` and `matching.ts`; the routes are in `routes/attachment-imports.ts`, under `/api/layers/:id/attachment-imports`, for whoever manages the layer. A manager who may edit only some rows, through another team, gets `403 whole_layer_required`: an import can touch every feature.

- **The way of an import:** `uploading` → (`complete`) `reading` → `preview` → (`start`) `importing` → `done`; also `stopped`, `failed` and `undone`. One at a time for a layer (`409 import_active`, with `importId`). The worker reads the zip and adds the files; which feature each belongs to is decided here.
- **The zip** is an upload with `for_attachments`, sent as any other, through `/api/uploads/:id/parts`. For `/api/uploads` it doesn't exist otherwise: not in the list, not readable, not loadable (`upload_for_photos`), and only who manages the import's layer may send or abort it. It isn't in the storage numbers.
- **Matching** is one SQL statement (`matchSql`), used by the preview, its list of files and the start. Both sides are trimmed, NFC and lower case; the worker gives the names as they are written, and only PostgreSQL lowers them. Every file gets one outcome: `matched`, `unmatched`, `several`, `over_limit`, `existing`, `repeated` or `unusable`.
  - `name_has_value`: by the file's own name and by its folder, separately. When only one finds a feature, that counts. Different features, or a name that several features have, make it `several`.
  - `folder_has_value`: by the folder alone, for photos numbered in a folder for each feature.
  - `field_has_name`: by the field's whole value first, since a file's name may have a comma, and then by its parts.
  - The way that finds the most files is suggested; of equals the first in this order. `others` has the ways that would send a file elsewhere, or send one that now goes nowhere.
  - `numbered` in a preview is a doubt, not a refusal: matched files whose name is only a number of 1 to 3 digits, in at least two folders that say no feature. With `101/1.jpg` and `102/1.jpg`, 101 and 102 may be features of another layer. It isn't in the fingerprint.
- **The suggestion** (`suggestSql`) counts by the same rules. Without a field, every text and whole-number field is tried but Karta's own row number, by which `12.jpg` would always find something. On 500 000 rows and 10 000 files, a preview takes 1 to 3 seconds, the suggestion among 13 fields about 6, and the start less than 1. That rests on a few plans PostgreSQL would not choose by itself; the comments in `matching.ts` say how they are kept.
- **The start does what the preview showed, or nothing.** The preview has a `fingerprint` of the data, the field, the way and every file's outcome and feature. The start locks the layer, matches again, writes the features in the same statement, and rolls back with `409 preview_changed` when the fingerprint differs. So a feature that was edited, deleted or got photos, and a field or id column that changed, are all noticed. After a replace it is `409 data_replaced`.
- **Once started,** each file keeps the preview's outcome (from `reason`), and those that were matched are `waiting`, `added`, `refused`, or `existing` or `repeated` when the worker found so. `counts.toAdd` is how many were matched at the start.
- **A zip or upload sent in parts** can be completed twice, also at the same time or after the server went away in between: when storage refuses to join the parts but has the whole file, it goes on.
- **While files are added** the layer's data can't be replaced, and its attachments can't be turned off (`409 import_active`). The worker checks the data and the feature again for each file.
- **Its jobs are never retried by hand.** One that fails or is lost ends the import, so that another can begin; the same zip sent again skips what is there. The queue itself starts an import again up to 5 times, over about 11 minutes when storage or the database is away; the job stays `running` meanwhile, and the check for lost jobs leaves it alone.
- **Locks** are taken in the order layer, import, job, here and in the worker.
- **Undo** hides what the import added, for 30 days after its end, also while attachments are turned off. Each can be restored as after a delete by hand.
- Webhooks get one `layer.updated` when an import ends having added something, and one when it is undone.

**In the panel (D-186).** `web/src/attachments/`; `layers/AttachmentsSection.tsx` has the layer's two switches.

- **Sending** (`sendQueue.ts`): one queue for each open Data tab, at most 3 files at once, so it goes on when the form closes or another feature is chosen. Leaving the tab cancels what isn't done, after a warning. A new feature's files are held until it is saved. Cancelling deletes the record; when only `complete` failed for lack of a connection, trying again doesn't send the file again.
- **Changes** under the feature form are saved at once, apart from Save. While a file is processed the list is asked for every 2 seconds, and every 10 after half a minute, only while the page is visible.
- **A replace** counts the attachments when the dialog opens and needs a tick to go on. When some were added meanwhile, it asks again and completes the same upload.

**Photos and files in popups (D-186).** A layer's entry in a style's `karta:layers` carries `attachments` (`data`, `idAttribute`) only when this caller may see them. When a popup of such a layer opens, and never on hover or ahead, it asks for the feature's attachments and shows up to three small pictures and the PDFs under its title. The viewer asks through `/pub/maps/:slug/layers/:layerSlug/items/:fid/attachments` with the map token, for clicks and search hits alike. The panel's maps ask through `/api` as the signed-in person, or through `/pub/layers/:slug/…` with the team's token in "View as <team>". An id that is not a string or a safe integer is not asked for. A refusal leaves the popup as it was, and closing the popup aborts the request. The large view (`web/src/attachments/lightbox.ts`) is one plain-DOM `<dialog>` for the panel, the popups and the viewer, so the viewer needs no Base UI. Signed addresses last 5 minutes, so a list older than 4 is asked for again before a picture is opened or a file is downloaded. The catalogue's preview map has no popups.

## Fields and empty layers (D-178, D-179)

Routes in `src/routes/layer-fields.ts`; `src/registry/field-changes.ts` checks and records the job, and the worker makes the change (see [the worker](03-karta-worker.md#field-changes-d-178)). Every change answers 202 with the job.

- `POST /api/layers/:id/fields {name, type}`, `PATCH …/fields/:name {name}` and `DELETE …/fields/:name`, for whoever manages the layer. An API key may add a field, never rename or remove one, nor retry such a job.
- Only uploaded vector layers whose table is in the data schema (`fields_not_supported`, 422). The key and the geometry are not fields (`field_not_found`, 404).
- Names are trimmed, 1 to 63 bytes, unique whatever the case, and without `{`, `}`, control characters or reserved names (`src/registry/field-names.ts`; the worker has the same rules in `fields.py`).
- **Row rules never move to another column.** A name that a row rule still has can't be taken. A freed name also rests for 90 seconds, longer than a replica's catalog may lag, except when a field is renamed straight back.
- **One thing at a time** (`src/registry/open-jobs.ts`): a field change is refused with `layer_busy` (409) while a replace, a build or another field change is queued or running, and a rename or removal also while an export is. While a field change is open, a replace, a publish, an export and their retries are refused in the same way. All of them look under the layer's lock.
- `GET …/fields/:name/usage` lists what names a field. For each style it says what it uses the field for (`uses`, and `mapStyleUses` for maps' own styles together): `look`, `label` or `filter`, as each is drawn differently without the field (D-229). Maps the caller can't read are only counted, and so are row rules, whose teams are never named. The same list comes with `field_in_use` (409), when a row rule, a map's filter or the feature id keeps a field from being removed.
- `POST /api/layers/empty {title, teamId?, geometryType, fields}`, for whoever may upload, with an upload's rules for the team. The layer has no extent until its first feature; a saved edit with a geometry grows the extent of any layer it is outside of. An extent that is empty because the table was too big to measure stays empty.
- **Saves from before a change** don't bring an old name back. A rename raises the revision of each map whose filter it rewrites (`map_changed`). A style's `PATCH` takes the `updatedAt` it was read with and answers `style_changed` (409) when it is another now. Settings that name a field are checked again under the layer's lock (`fields_changed`, 409). A layer's `fields` are replaced as a whole, so its `PATCH` takes the list it was made from as `previousFields` and gives the same answer when the layer has another one now: a form that was open for long never deletes the labels or rules (D-180) that someone else saved. The list can take at most 256 KB as JSON (`fields_too_large`, 413).
- **How a value is shown** is `display` in its field's settings: `link`, `image` or `markdown` (D-159, D-189), and for the first two an optional `template` such as `https://photos.example.com/{value}.jpg` (D-188). `@karta/job-types/field-display` says what suits a type: any of them for text, a template with a link or an image for whole numbers. A save that doesn't fit is `400 invalid_fields`; a stored setting that no longer fits is left out where it is read. `@karta/job-types/address-template` checks a template by filling it with two values that must give the same origin, and fills it in the browser, which checks the origin again. The server never asks for these addresses.

## Layers made from other layers (D-253, D-260 to D-262)

Routes in `src/routes/recipes.ts`, all `experimental` (D-254); the code is in `src/recipes/`. A recipe is checked by `checkRecipe` (`packages/schemas/typescript/src/recipe.ts`), which the panel uses too: it works out the fields and the kind of shape after each step.

- `POST /api/recipes/check` checks and makes nothing. `POST /api/recipes` checks, records a `recipe_run` job and answers 202 with it. `GET`, `PUT` and `DELETE /api/layers/:id/recipe`, and `POST …/recipe/run`, are for whoever manages the layer. `GET /api/layers/:id/made-layers` lists what is made from a layer, and from that in turn, as far as the reader may see it.
- **Rights** (`rights.ts`): each source must be a vector layer in PostGIS, or a raster of values whose uploaded file is still there (D-261), that the person reads whole and may export, and that has no row rule for any team. A layer that a custom tool gets is a source too. The layers are locked in the order of their ids, and the rights are read in a second statement, so a rule stored at the same moment is seen. A source that is closed to the person reads as one that isn't there.
- **Two owners:** the layer belongs to its team, the recipe to the person who last saved or ran it. A run uses that person's rights as they are then.
- **What others see** (`hide.ts`): someone who manages the made layer but can't open a source gets a made-up id for it, no title, and neither the conditions nor the field names that came from it. Such a recipe can't be sent back. What a custom tool was given and what it reported is left out for them too.
- **Following** (`schedules/want.ts`, `runner.ts`): each made layer has a row in `layer_schedules` without an address. A round wants a run when a source's `revision` differs from `recipes.source_state`, at most every 10 minutes for one layer. It isn't wanted while the schedule is paused or the recipe has stopped. Times can be set as well, for sources that change outside Karta.
- **A row rule** stored on a source sets `recipes.stopped` in the same transaction (`made.ts`). The answer names the made layers in `madeLayers`.
- **Refused on a made layer** (409 `layer_has_recipe`): feature edits and restores, new data, field changes, attachments, and an address in its schedule. A layer's JSON says `hasRecipe`.
- **Too often:** three runs within 10 minutes make the next one wait. One that a person asks for gets 409 `made_too_often`; one that Karta starts comes later.
- **A first run that failed** can be retried as a job. A run of a layer that exists can't: the recipe is run again instead, as it is now.
- **Custom tools** (D-260, `recipes/tools.ts`): the worker writes `karta.tools`, and `karta-app` only reads it. It never calls a tool. `GET /api/tools` lists them for whoever may make layers, without their addresses. The check of a recipe takes the manifests from there. `usedTools` in `GET /api/layers/:id/recipe` says which tools made the present data.
- **A tool's own words** (`jobs/tool-words.ts`): in the error of a job or a schedule they follow ` It says: `, and are cut off for a person who can't open every layer of that run. A search in errors doesn't find them either.
- **Recipe files** (D-262) are the panel's alone: `packages/schemas/typescript/src/recipe-file.ts` writes and reads them, and there is no route.

## Maps (D-067 to D-069)

Routes under `/api` (`src/routes/maps.ts`, `src/maps/service.ts` and the files it names at its top). Any signed-in user reads the maps they may and changes their own (D-085); a publisher may make their own public (D-170); map keys need an admin.

- `GET /api/maps` lists the maps, most recently changed first, with the layer count and the basemap's name.
- `POST /api/maps` with `{ title, description?, layerIds? }` creates a map. The slug comes from the title, with `-2`, `-3` added when taken. `layerIds` adds those layers with their default style, visible, at full opacity.
- `GET /api/maps/:id` gives the map with its layers, bottom first. Each layer carries a short summary of the layer and the name of the style it uses.
- `PUT /api/maps/:id` is the editor's Save. It replaces the fields and the whole layer list in one transaction. The map row is locked and the request's `revision` compared: a stale one answers `map_changed` (409), so of two saves from the same revision exactly one wins.
  - `groups` and each layer's `groupId` arrange the layers (D-174, `src/maps/arrange.ts`). A group's layers must stand next to each other (`group_split`, 422), and a group without layers is dropped.
  - Each layer may have a `filter`, a rule on its attributes (D-175). It says what this map draws, not who may read. `@karta/job-types/map-filter` turns it into a MapLibre expression, for the assembled style here and for unsaved filters in the panel. A condition that a tile can't answer as SQL does is refused (`filter_not_supported`, 422). A saved filter whose attribute has gone gives `filterProblem`, and the layer draws nothing on that map. The map's search applies the filter in SQL; `/ogc` doesn't.
- `PATCH /api/maps/:id` changes the title, description or slug. `POST /api/maps/:id/duplicate` copies a map with its layers, basemap and view, titled "<title> (copy)" by default. `DELETE /api/maps/:id` deletes it.
- `GET /api/layers/:id/maps` (whoever manages the layer) lists the maps a layer is in, for the layer's delete dialog. Those the caller can't read are only counted, in `otherMaps`. `blocksDelete` marks someone else's map, which stops a publisher from deleting the layer; `opensLayer` a public map that keeps showing the layer once it is private, and `otherOpening` counts those among `otherMaps`.
- Every write bumps the revision and sends NOTIFY `map` in its transaction.
- Map JSON carries `visibility`, `activeKeyCount` (keys neither revoked nor expired) and, for each layer, the layer's own `visibility`.
- `POST /api/maps/:id/visibility` with `{ visibility: "public" | "private" }` shares or unshares a map (D-071). It sends NOTIFY `map` but does not bump the revision, because the editor's draft does not hold visibility. `PUT` ignores `visibility`.
  - Besides admins, a map's owner may make it public (D-170): a publisher, when every layer on the map is public or managed by a team of theirs with `can_make_public` (else `make_public_required`, 403), when no layer that isn't public has a row rule (else `row_rule_admin_only`, 403), and when the map has no active key and no admin's share. While that stays true, the owner also edits and deletes the public map, and a save that would make it untrue is refused. Map JSON says so in `canMakePublic` and `canEdit`. Not when an admin took the map down (`maps.taken_down`, `403 taken_down`, D-208).
  - The owner may always make the map private or delete it, whatever their role or its layers are now, unless it has an active key or an admin's share.
  - Making a map public, and each `PUT` of a public one, records the layers it opens in `opened_layer_ids`: every layer for an admin, only those that aren't public for its owner. Making it private empties the list.
  - A layer on a public map that is neither public nor opened is **closed** (`closed` on the map's layer). `GET /api/maps/:id` leaves out a layer hidden from the reader: not public, not opened, not granted by a share and not readable by a team of theirs. The owner gets the entry with its title, slug, kind and style name null, so they can take it off. The Share dialog's lists do the same. The map's picture is kept from everyone but admins who doesn't read every layer on it whole, by their own rights or an admin's share; an owner under a row rule sees it only when the audit log says that they sent it (D-223, `mapPictureHiddenSql`).
  - When only closed layers are in the way (`canEditWithoutClosed`), the owner may save the map with `PUT` without them. The rights are checked on the layers the map opens, then on the new list.
- Changes of a map lock the person first, then their teams, the map and its layers. Creating a map key does the same. So a change never waits for a person while it holds a map, which changing or deleting that person may need.
- A change of a layer locks the layer first, then the person and their teams, so with a change of a team in between the three can still deadlock. Changes of layers, maps, permissions, teams, members and roles run through `transact` (`src/db/retry.ts`), which runs a transaction again, at most twice, when PostgreSQL ends it to break a deadlock. Its work therefore doesn't call the storage. A job may be added in it: the queue is in the same database.
- Sharing with teams (D-133): `GET /api/maps/:id/teams` lists every team, whether the map is shared with it and which of the map's layers it can't read on its own. `PUT` and `DELETE /api/maps/:id/teams/:teamId` share and stop sharing, without a revision bump. An admin's share of a map with layers the team can't read answers `share_grants_layers` unless `grantLayers` is true; an owner shares only with a team that reads every layer. When an admin adds layers that aren't public to a map shared this way, `PUT /api/maps/:id` answers the same `share_grants_layers`, naming teams and layers, until it carries `grantLayers: true` (D-168).
- Errors: `duplicate_layer` (400), `layer_not_found`, `style_not_found` and `basemap_not_found` (422), `map_slug_taken` and `map_changed` (409). A slug is lower-case letters, digits and single dashes, at most 100 characters. A map has at most 100 layers.
- The foreign keys keep maps consistent. Deleting a layer removes it from its maps. Deleting a style a map uses makes it use the layer's default. Deleting a basemap a map uses makes it use the instance default. `GET /api/layers/:id/styles` reports `usedBy`, the number of maps that chose each style.

## API keys (D-072)

Routes under `/api` (`src/routes/api-keys.ts`, `src/keys/`). Map keys need an admin. Any signed-in user lists, makes and revokes their own personal keys; admins see and revoke every key (D-085).

- **Format**: `karta_<prefix>_<secret>`.
  - The prefix is 10 random characters of lowercase base32, unique. It names the key in lists and logs.
  - The secret is 32 random bytes as base64url.
  - Only the hex SHA-256 of the whole key is stored. The whole key is returned once, at creation.
  - Parsing is strict: anything that does not match the pattern is not a key.
- **Kinds**:
  - A map key reads one map's layers, through the map or directly. Deleting the map deletes its keys.
  - A personal key reads as its user while they are active: everything for an admin, otherwise the union of what their teams allow (D-166).
- **Access** of a personal key, chosen when it is made and never changed (D-172): `read`, the default, or `write`. A map key is always `read`.
- **On `/api`** (D-172), a personal key is sent as `Authorization: Bearer` and is looked up in the database on each request, with its user, role and teams, so a change to any of them counts at once.
  - The request acts as the key's user, and no cookie is read. `c.var.key` holds the key, and services get it with the actor.
  - `src/auth/requirements.ts` says for each route which key it takes: read, write or none. A route that doesn't say takes none, from an admin's key too.
  - Services refuse with `key_not_allowed` a change that would open data on the side: `visibility`, `grantLayers`, removing a row rule, or a private layer added to a public map.
  - Errors: `invalid_api_key` (401, also for a revoked or expired key and a disabled user), `api_key_in_url` (400), `key_not_allowed` and `key_read_only` (403), `rate_limited` (429; failed keys have their own limit per address, the size of the one on sign-in).
- **Status** is computed at request time: `revoked`, else `expired` from `expires_at` on, else `active`.
- `GET /api/api-keys?kind=&mapId=&status=` lists keys, newest first.
- `POST /api/maps/:id/keys` with `{ name, expiresAt? }` creates a map key, and `POST /api/api-keys` with `{ name, expiresAt?, access? }` a personal key for the signed-in user. They answer `201 { key, secret }`. The name is 1 to 100 characters. The expiry is optional, in the future, and at most 5 years ahead; a `write` key must have one, at most 366 days ahead (`expiry_required`, `expiry_too_late`, 422).
- `POST /api/api-keys/:id/revoke` revokes a key. Revoking twice keeps the first time. There is no delete: revoked keys stay listed.
- Errors: `invalid_body` (400), `map_not_found` and `api_key_not_found` (404).
- Every write sends NOTIFY `api_key`. A revoked key stops working within seconds, and within the catalog TTL at worst. A tile token already issued lives out its few minutes.
- There is no "last used": recording it would write to the database on the tile path.

### MCP, for AI agents (D-245)

`POST /api/mcp` (`src/routes/mcp.ts`, `src/mcp/`) speaks the Model Context Protocol over Streamable HTTP, for the `api` role.

- **No state**: each request is answered from itself, as JSON. There are no sessions and no streams (`GET` and `DELETE` get 405), so any replica can answer. The official SDK serves the specification of 2026-07-28 and clients of the versions before. Only `server.ts` imports it, and the first request loads it.
- **Who comes in**: a personal API key in `Authorization`. A session gets `api_key_required` (401), and an `Origin` other than the public address gets `cross_origin_request_refused` (403) before the key is looked at.
- **Tools** (`tools.ts`) call the routes of `/api` inside the process (`call.ts`): a function call with the caller's key, without the network. Guards, limits, checks, errors and the audit log are therefore those of the API. The audit log gets `via: "mcp"` in its details.
- **Only tools refuse** what the API would allow: saving a map that is public or has a map key of its own (`map_is_public`, `map_is_embedded`), or a style that visitors see (`style_is_public`). `PUT /api/maps/:id` is sent with `visibility: "private"`, which the service refuses for a map that was made public meanwhile.
- **`make_layer`** checks a recipe, starts its job and, called again with the job, says how far it is and which layer it made (D-253). **`list_custom_tools`** gives the custom tools with their manifests (D-260).
- **Limit**: 60 calls a minute and key of the tools that change something, in memory, per replica. The rest of `/api` has no such limit.
- **`check_map`** (`check.ts`) finds missing fields, empty layers, a page without a legend, layers without credits, and labels and texts with too little contrast. It reads the map; it doesn't draw it.

### The tile-token exchange with a key

`POST /api/tile-tokens` with `Authorization: Bearer karta_…` needs no session. It is registered before the session guard: with a key, the key decides, even next to a session cookie; without one, the session decides as before.

- A map key gets a map token: `{ sub: "key:<id>", teams: [], admin: false, map: <map id> }`.
- A personal key gets its user's own claims, read from the database. A key whose user is gone or disabled is refused.
- The token never outlives the key: its expiry is the earlier of the two.
- A bad, unknown, revoked or expired key gets `401 { error: "invalid_api_key" }`.

## Basemaps (D-046, D-070)

Routes under `/api` (`src/routes/basemaps.ts`, `src/basemaps/`). Any signed-in user can list them; every change needs an admin.

- `GET /api/basemaps` lists them, the default first, each with `usedBy`, the number of maps that chose it.
- `POST`, `PATCH` and `DELETE` on `/api/basemaps[/:id]`. Names are unique (`basemap_name_taken`, 409). The default cannot be deleted (`basemap_is_default`, 409). The first basemap created becomes the default.
- `POST /api/basemaps/:id/default` makes it the default. Writes take one advisory lock, so there is always exactly one default.
- `POST /api/basemaps/check` with `{ type, url }` checks a basemap without saving it. Create, and any update that changes the type or URL, run the same check and refuse with the same errors (422).
  - A vector style URL is fetched and must pass the same check as the basemap style cache. The answer includes the style's name.
  - A raster URL needs `{z}`, `{x}` and `{y}` (or `{-y}`). Tile 0/0/0 is fetched and must be an image.
  - A fetch that fails answers `basemap_unreachable`; a wrong answer `invalid_basemap`. Every fetch goes through the outbound guard.
- Every write sends NOTIFY `basemap`. The basemap style cache is keyed by URL, so a new URL is fetched afresh; a changed document at the same URL is seen within its 10-minute TTL.
- A key in a basemap URL is stored as given. It reaches every map viewer's browser.

## API documents (D-108 to D-110)

Three OpenAPI documents describe what clients can call. All are public:

| Document | Where | How it is made |
|---|---|---|
| Admin API (`/api`) | `/api/openapi.json`, OpenAPI 3.1 | Generated from the route descriptions |
| Public delivery (`/pub`) | `/pub/openapi.json`, OpenAPI 3.1 | Generated from the route descriptions |
| OGC API (`/ogc`) | `/ogc/api`, OpenAPI 3.0 | Hand-written (`src/ogc/openapi.ts`), checked by the OGC test suites |

- **Route descriptions** (`src/openapi/`). Each route file exports a `…Docs` list next to its handlers: method, path, tag, summary, who may call it, the query and body as the **same zod schemas the handler parses**, the responses, and the route's own error codes. zod 4 turns the schemas into JSON Schema; schemas given an id with `named` become shared components.
- **Errors** are described once: `400 invalid_body` or `invalid_query`, `401 unauthenticated`, `403 admin_required` and `cross_origin_request_refused` follow from the route's auth. Each route adds its own codes, which are part of the contract. better-auth's routes answer `{code, message}` instead.
- **Every route says its `stability`** (D-220): `stable` is part of the promise in [`docs/api-stability.md`](../api-stability.md); `internal` serves the panel only and may change without notice. The documents carry it as `x-stability-level`, and the reference shows it in the description.
- **The promise is checked** (`src/openapi/breaks.ts`, `pnpm api:guard`): CI compares the committed documents with those of the highest version tag and fails on a break that `openapi/breaking.md` doesn't name with its decision. It also fails when a guide names an internal operation. Webhook bodies and the OGC document are promised too, but not in what it compares: exact tests of each message and the OGC suites guard them.
- **They cannot drift** (D-109):
  - `src/openapi/coverage.test.ts` fails when a mounted route has no description, or a description has no route;
  - `valid.test.ts` validates both documents as OpenAPI 3.1;
  - response schemas are strict objects, and integration tests check real responses against them with `expectDocumented(operationId, status, body)`;
  - `openapi/admin.json` and `openapi/pub.json` are committed copies (with a relative server URL); a test fails when they differ from the code, so every API change shows in review. `pnpm openapi` rewrites them.
- **Version** (D-110): the root `package.json` `version` (`src/version.ts`). It is `info.version` of the documents, and `GET /api/health` reports it. The API is not stable before 1.0.0.
- **For AI agents** (D-244, `src/agents/`): `/llms.txt`, served with the SPA, leads to `GET /api/agents/guide.md` (`guide/agent-guide.md`, the page that the website shows too) and `GET /api/agents/openapi.json` (the operations in `AGENT_OPERATIONS`, under 100 KB). All three are open, and the same for everyone.
- **The reference page** is `/docs/api` in the SPA (see `07-admin-panel.md`).

### Errors and shapes (D-111)

Every error on `/api` and `/pub` is JSON, `{error, message, …details}`. `error` is a stable code; `message` is for people. The codes follow one pattern:

| Case | Status | Code |
|---|---|---|
| The request doesn't match the schema | 400 | `invalid_body`, `invalid_query` |
| No session; an invalid or expired token or key | 401 | `unauthenticated`, `invalid_token`, `expired_token`, `invalid_api_key` |
| Not allowed | 403 | `admin_required`, `cross_origin_request_refused`, `password_change_required` (D-259), … |
| The resource in the path doesn't exist, or the caller can't read it | 404 | `<entity>_not_found` |
| A conflict with a name or slug | 409 | `<entity>_<field>_taken` |
| The resource is in the wrong state | 409 | `<entity>_not_<state>` |
| A JSON body or a file is too large | 413 | `body_too_large`, `file_too_large` |
| The body or query names something that doesn't exist | 422 | `<entity>_not_found` |
| Nobody expected it; the log has the error | 500 | `internal_error` |
| A database or upstream limit was hit | 503 | `<thing>_timed_out`, `unavailable` |

- A message says what happened and what to do next, for someone who can't read the log or change the environment. What only the operator needs (another server's error, a table's name) goes to the log. A `404` or `422` for something that isn't there has the id that was sent in `id`, and is the same for what the caller may not see.
- A body can be at most 4 MB, or 64 MB for a feature (`src/net/body-limit.ts`). Files, maps and styles have limits of their own.
- A layer appears in one shape everywhere: the `Layer` of `GET /api/layers/:id`, for the caller. Where only a reference is needed, it's a `LayerRef` (`id`, `slug`, `title`).
- A person is `{id, name}` everywhere, or null when there is none or they were deleted (D-220). `name` is null for a caller who can't see it elsewhere: admins see every name, others only their own and those that belong to what they read, such as a map's owner. `src/users/names.ts` fills them in, with at most one query for an answer and none for who isn't an admin.
- `sourceSchema`, `sourceTable` and `geometryColumn` of a `Layer` are null unless `canManage` (D-220).
- A code means one thing and has one status. Only `<entity>_not_found` has two: 404 for what the address names, 422 for what the body or the query names.
- `/ogc` follows the OGC standards instead, with `{code, description}`, also for a path that doesn't exist.

### List queries (D-143)

Four lists page, sort and filter on the server. Common parameters: `limit` 1 to 200 (default 50), `offset` 0 to 100 000, `sort` (a field below, `-field` for descending, ties by id), `q` (1 to 200 characters, case-insensitive substring, `%` and `_` literal). A filter takes one value or several, comma-separated. The answer keeps its list key and adds `total` (matches before paging). Unknown parameters or values: `400 invalid_query`.

| Endpoint | `q` matches | Filters | `sort` fields (default) |
|---|---|---|---|
| `GET /api/jobs` (publishers, admins) | type, error message | `status`, `type`, `maintenance` (D-076) | `created`, `started`, `finished`, `type`, `status` (`-created`) |
| `GET /api/uploads` (publishers, admins) | filename | `status`, `unused` (D-258) | `created`, `filename`, `size`, `status` (`-created`) |
| `GET /api/exports` | filename, layer title | `status` (the job's), `format`, `all` (admins) | `created`, `filename`, `size`, `expires`, `format` (`-created`) |
| `GET /api/layers` | title, slug, keywords | `kind`, `mode`, `visibility`, `source` | `title`, `updated`, `created`, `kind`, `mode` (`title`) |

`GET /api/layers` pages only when `limit` is given; without it, it answers every layer the caller reads, filtered and sorted. Its rows are filtered by permission first (D-085), then in memory.

`GET /api/audit` (admins, D-145) takes the same parameters: `q` (title, actor email, route), filters `action`, `entityType`, `actor` (user ids), sort `at` (`-at`). Its list key is `events`.

### Audit, events and stats (D-145)

- **Audit trail**: a middleware on `/api`, after the session check, records each successful POST, PUT, PATCH and DELETE in `karta.audit_events` (actor and email, action, item type, id, title, route pattern, status, details). The item and action come from the matched route; the id and title from the response or a lookup, never secrets. A handler sets `c.set("audit", {...})` to add detail or `false` to leave a request out. Deleting a team records who was in it. What single sign-on changes, an account made or a role or teams, is recorded with the actor "Single sign-on" and `via: "single_sign_on"`. Best effort: written after the change, and a failed write is logged, never returned. Sign-ins and changed passwords come from better-auth's session hook, and a password set through a link from its route.
- **Job events**: the `jobs_notify_change` trigger sends `karta_jobs` notifications (`id`, `type`, `status`, `progress`, `createdBy`, `layerId`, `uploadId`, `finishedAt`). The hub (`src/jobs/events.ts`) holds one LISTEN connection per `api` replica, reconnecting with backoff, adds `routine` (the same rule as the list's), and fans them out. `GET /api/events` is a server-sent event stream: `event: job` (admins every job, publishers their own and those of layers they manage, others their own; asked again before each send, so a lost role, team or session counts at once), `event: live` with whether the hub hears the channel itself (D-276; with `true` again when changes may have been missed), `event: notice` with the name of one of the bell's other lists that may have changed (D-278), `event: ping` every 25 s, `retry: 5000`; a stream ends after 15 minutes or when its replica stops, a slow client keeps at most 500 pending events. No replay.
- **A map's design** (D-202, D-203): `maps.design` is one JSON document, checked by `MapDesignSchema` in `packages/schemas/typescript/src/map-design.ts`, which the editor's "Edit as JSON" uses too. The viewer's bundle takes only types and small helpers from `map-page.ts` beside it. A style of a map with a design carries it in `karta:design`, with `karta:images` (where its pictures are) and `karta:basemaps` (what visitors may choose from, for `?basemap=`). Pictures (`src/maps/images.ts`, `src/routes/map-images.ts`): `POST /api/maps/:id/images` stores one, `GET /api/maps/:id/images/:name` is for the editor and the preview, `GET /pub/maps/:slug/images/:name` gives visitors those of the saved design, for a private map with the map's token. Uploaded fonts a design names are at `GET /pub/maps/:slug/fonts/:id` in the same way, and at `GET /api/fonts/:id/file` for the editor and the preview (D-204). What a click and the pointer do is kept per layer in `map_layers.interaction` and comes as `interaction` in the layer's entry of `karta:layers` (D-206). `design.basemap` and `design.scene` change the assembled style (D-205): `packages/schemas/typescript/src/map-scene.ts` recolours the basemap by groups of its layers, finds the place below its names or buildings, and makes the projection, sky and light. The map editor asks for the style with `?plain=true`, without these, and applies them itself with the same functions. A layer's own style in the map (`map_layers.style`) is checked in `src/styles/check.ts`, as a layer's styles are.
- **Numbers, charts and filters** (D-211 to D-213, `src/data/`): `GET /pub/maps/:slug/data/:block?bbox=&filters=` works out one block of the saved design, `GET /api/map-drafts/:id/data/:block` one of a draft for the preview, and `POST /api/maps/:id/block-data` a block that the editor sends. All three end in `blockData` (`block-data.ts`), which finds the layer, checks the reader, and adds the row rules, the map's filter and the visitor's choices to one condition. `totals-sql.ts` writes the SQL and `totals.ts` runs it: read-only, with its own `statement_timeout`, few at once, answers kept for a minute by layer revision. What a choice means is in `packages/schemas/typescript/src/map-data.ts`, for the browser too; the style's `karta:filterFields` gives the browser the fields it needs for that.
- **Map drafts** (D-207, `src/maps/drafts.ts`, `src/routes/map-drafts.ts`): `GET` and `PUT /api/maps/:id/draft` are one's own draft. `GET /api/map-drafts/:id/style.json` gives the style of any draft whose map the caller may edit, built by the same code as `/pub/maps/:slug/style.json` (`src/styles/map-style.ts`), with the caller's own rights to layers. `GET /api/map-drafts/:id/events` is a server-sent event stream: a write sends `karta_drafts` with the draft's id and version, heard on the connection of the job events, and the stream then reads the version, and the right to it, from the database; it does so at each ping too, and after a lost connection. The background role deletes drafts untouched for 30 days.
- **Layers that are closed to whoever asks** (D-223, `src/maps/closed.ts`): `designFor` gives map JSON its design. Readers get it without what is about a layer that is closed to them, and the map's owner with a `closed` block in its place. `fillClosed` (`packages/schemas/typescript/src/map-data.ts`) turns that back on a save, so the database never holds one. Drafts keep what was sent and are filled when drawn.
- **Versions of maps** (D-217): `keepVersion` (`src/maps/keep-version.ts`) runs in the transaction of each save, rename, copy and restore, before the change and after it, and adds a row only when the map differs from its newest version. PostgreSQL builds and compares the document. `GET /api/maps/:id/versions` lists them, `PATCH /api/maps/:id/versions/:versionId` names one, `DELETE` on the same address deletes one that isn't the map as it is now (D-228; its pictures go with the clean-up of unused ones, a day later), and `POST /api/maps/:id/versions/:versionId/restore` saves the map as it was (`restore` in `src/maps/service.ts`). `restorable` there decides which layers come back, and which private ones others would then read: unless the body names each of those in `openLayers`, the answer is 409 `layers_would_open` and nothing is written. The routes of a draft's preview take a version's id too, but for the camera. The background role deletes old ones (`src/maps/versions.ts`), before unused pictures.
- **Sample data** (D-219, `src/sample/`, `src/routes/sample.ts`): one's own only, by a session, for publishers and admins. `POST /api/sample` stores `sample/sample-data.gpkg` as an upload of the caller and records its `vector_ingest` job. `finish`, in the background role, makes the map of `sample/map.json` once that has succeeded; the row of the upload is claimed in the same transaction, so two replicas make it once. `GET /api/sample/removal` says what `DELETE /api/sample` would do: it runs the same deletions and undoes them, so both refuse for the same reasons. The removal marks the upload `removing`, stops a load under way, and then deletes map, layers and file. A layer's use by other maps is looked up under that layer's lock.
- **`GET /api/stats`**: counts of layers (those the caller reads), maps and styles; for admins also users, storage bytes (uploads, current builds, exports) and jobs running or failed in the last 24 hours, `null` for others. For admins and publishers, `firstSteps` says which of the checklist's four steps they have done themselves, without sample data (`null` for others).
- **`/api/jobs?mine=true`** narrows the list to the jobs the caller started.

### Metrics (D-183)

`src/metrics/` answers `GET /api/metrics` in the Prometheus text format, written by hand. What it reports and which alerts help: [`docs/operations.md`](../operations.md#monitor).

- Mounted in `src/app.ts` before the route groups, in every role, and only when `KARTA_METRICS_TOKEN` is set; without it nothing is counted either. The token is compared by digest in constant time.
- **Requests** are counted by a middleware in front of everything, by the pattern of the matched route: the first that names the whole path, or else the longest that ends in `*`. A path that doesn't exist counts under `/api/*`, `/ogc/*`, `/pub/*` or `/*`. The time is that until the answer's headers.
- **Tiles** are counted in the tile routes. On the tile path all of this adds to numbers in memory: no query, and nothing waited for (rule 2).
- **Jobs, schedules and webhooks** are read at each scrape, one query each with a 2-second `statement_timeout`. A source that fails is left out, `karta_metrics_source_up` says 0 for it, and the log says so once. A replica with neither `api` nor `background` leaves them to the others. One without `tiles` leaves out the catalogue, which it doesn't keep.
- No label holds the name, id or address of anything.
- **What the installation stores** (D-263, `src/stats/storage.ts`) is a source like the others, but its answer is kept for a minute for each replica: its sums read whole tables. What counts against the limit is exact, the database's size is `pg_database_size`, and what lies in object storage is added up from the records, never listed from the bucket.

### Scheduled refresh (D-176)

A layer can keep its data up to date by itself: `GET`, `PUT` and `DELETE /api/layers/:id/schedule`, and `POST …/schedule/run` for a run now. Whoever manages the layer may; a key with `write` can only start a run. The code is in `src/schedules/`: `service.ts` for the API, `runner.ts` for the work, which runs on the replicas with the role `background` ([above](#background-work-d-185)).

- **What a run does**: an uploaded layer's file is downloaded and goes through the same replace as one a person uploads, always with `keep_row_rules`; a registered table is refreshed, and built again when the layer is published. Neither ever drops a row rule or accepts dropped columns: a file or table that no longer fits fails the run, and the data stays as it was. So does a file without rows when the layer has some (`refuse_empty`). A raster loads as a raster only.
- **One run at a time**: a round every 15 seconds finds what is due. At most four runs go on at once, and one per host, so a slow server holds up only its own. A run is `layer_schedules.run_id`, and whoever works on it writes a `run_token` of its own first, with the number of its attempt (`run_attempt`): an earlier attempt can't take the run back from a later one. Everything it writes, the job included, holds only while the row still has both, so a replica that was frozen and wakes up late can't replace anything. A run waits for a replace or build of the layer that is going on. One missed while the server was down happens once. While a run only waits, its schedule can be changed, turned off or removed, and the run is dropped; once it has begun, a change is refused (409 `schedule_running`).
- **A run ends with its last job**: for a published layer that is the build, so a run whose tiles could not be built has failed. The next run builds them again even when the file is the same. A run gets its job in the transaction that records it. A replica that stops hands its runs back, and the run of one that died goes to another after about a minute. A run that the queue no longer has is failed or given back ([Background work](#background-work-d-185)).
- **The download** goes through the guard for outbound requests (`createDownloader`), with every redirect checked again, `KARTA_UPLOAD_MAX_BYTES` as the limit (after decompression too), 2 minutes of silence, 10 KB a second on average after the first minute of sending, and `KARTA_SCHEDULE_TIMEOUT_MS` in all. It is streamed to storage in parts. Only a 200 whose end can be told counts: a file cut short, or an answer with neither a length nor chunks, is refused before anything is recorded.
- **Private hosts**: only those in `KARTA_PROXY_ALLOW_PRIVATE`, and only for an address that an admin saved while it led there (`address_by_admin`). That opens the list for the address's own origin alone: a redirect must go to a public address, and a public address stays public only, whoever set it. Changing the times leaves the approval as it is; a new address is judged by who sets it. The header of an address on a private host is an admin's to change (403 `admin_required`), so that nobody else decides what is sent there.
- **Unchanged files do nothing**: the stored `ETag` and `Last-Modified` are sent, and the content's SHA-256 is compared. They count only while the layer still has the file they came from.
- **Old files go**: when a run has worked, the files that earlier runs fetched for the layer are deleted, failed ones too, except the last one loaded before the present one. Only uploads marked `schedule_layer_id`, never one a person uploaded, and with the checks of a normal delete, so one that a layer or a job uses stays. It is best effort, and tried again after the next run that works. The clean-up of uploads deletes those of layers that are gone or have no schedule any more, except the file in use.
- **The address and the header are secret**: the value is encrypted (`KARTA_SECRETS_KEY`), never returned, and dropped when the address changes at all, unless it is sent again. Neither is in errors, logs or the audit log. The upload is named after the layer.
- **Retries**: the queue tries a run again, at most 3 times, when its connection failed or timed out, or something unexpected broke. A run that a person asked for is not tried again after a connection failure: they see at once what is wrong. Only the last attempt counts as a failure.
- **Failures** are counted in a row; after 10 the schedule stops, with an audit entry `schedule_stopped` by "Schedule". Saving it starts it again, and so does a run asked for that works. A new address or header, or saving a stopped schedule, also clears the last failure. `GET /api/schedules/failures` gives the bell the failing layers a person manages.
- **It belongs to the layer**, not to who set it, and goes on when they leave. Its uploads and jobs have no person, though the files count for the [storage](#storage-per-person-d-196) of who set it; the upload stays with the team of the layer's current file while that team manages the layer, and is for admins only otherwise.

### Loads per person (D-223)

`src/jobs/loads.ts`. `record` refuses a load (`vector_ingest`, `raster_build`, `recipe_run`) with 409 `too_many_loads` when the person who starts it has `KARTA_USER_UNFINISHED_LOADS` that are queued or running, under a lock per person; so does a retry. `POST /api/uploads` refuses too, before the file is sent. Loads of schedules have no person and don't count. `enqueue` sends whose load it is as metadata: who started it, or for a schedule who set it. It isn't in the payload, so it doesn't stay in the job's row when the person is deleted.

### Storage per person (D-196)

`src/uploads/limit.ts`. `KARTA_USER_STORAGE_MAX_BYTES` is the most each person may store; admins, by their role in the database at that moment, have no limit. Unset, only the number of open addresses is checked (see late files below).

- **What a person uses** is one statement, for one person or for all:
  - their uploads that are not aborted, by `uploads.counts_for`. That is the uploader, or who set the schedule that fetched the file. It gives no rights; `uploaded_by` does. A multipart upload that arrived with another size loses its file, and then counts for nobody, unless storage could not delete it;
  - their attachments by `created_by`, as long as the row is there: deleted ones too, until the clean-up. A refused one goes a day later. A caption can be set only on one that is `processing` or `ready`, so it can't put that off;
  - for an import of photos, beside the photos it has added, what is left of the zip's size or the photos still to come, whichever is more, for who sent it. The total stays what its start checked, until the zip is deleted at the end.
  - the tables of layers they had made from others, by `recipes.owner_id` and `recipes.bytes`, and of those they kept without the recipe, in `kept_layers` (D-253).
- **A recipe's run** gets the room that is left as its limit. A person with a limit has one such run at a time, so two can't both fill the same room (`src/recipes/retry.ts`).
- **The whole installation** (D-263): `KARTA_STORAGE_MAX_BYTES`. The same statement without a person gives what everyone stores, with the rows of admins and those that count for nobody; there each table is added up by itself, which PostgreSQL does with several workers. `assertRoom` asks it after the person's limit, under one advisory lock for the installation (`karta.storage`), taken only where the setting is on and held to the end of the transaction. It refuses with `409 installation_storage_limit`, with `limit` and `used` for every reader. Late files are held to 3 times that limit as well, summed over all addresses. `roomsOf` gives both rooms where no lock is wanted: a schedule's download, and a recipe's run, which gets the smaller of the two that are left, with `max_bytes_of` in its payload when that is the installation's. Runs for several people at once can each take what was left. `GET /api/me/storage` answers `installation` where the setting is on, and `GET /api/storage` gives admins the figures of the metrics (`src/stats/storage.ts`).
- **`assertRoom`** comes last in the transaction that adds something: it takes an advisory lock on the person, then reads the sum with the new rows in it. Whoever holds that lock waits for no other, so it can't be part of a deadlock. Two uploads at the same moment can't both take the last room.
- **Checked** when an upload, an attachment or a zip is started, and again when it is completed, since the limit may have been lowered. A refused completion leaves it pending, to be completed once there is room. The start of an import checks the photos it would add, as far as they are more than the zip.
- **Refused** with `409 storage_limit` and `limit` in bytes. `used` is there only when it is the reader's own.
- **The announced size holds in storage:** `presignPut` and `presignUploadPart` sign `Content-Length`, so an address refuses a body of another size, now and after the upload was completed. Browsers and curl send the header by themselves. The store must honour signed headers, as S3 and RustFS do (the storage smoke test proves it). With one that doesn't, the size is still checked on completion, but an address could be used for a larger file afterwards.
- **Late files** (`src/uploads/addresses.ts`): the address to send a single file, a zip or an attachment to goes on working after its record was aborted or deleted.
  - Each one is written to `send_addresses` in the transaction that makes the record, so it doesn't matter who or what removes that record. Uploads in parts have none: storage ends their addresses with the upload.
  - An address whose record is gone counts as late until the clean-up has been there. One of a photo or a zip counts so from the start, as long as a file can come: a ready photo has a new key, and a zip is deleted. `assertRoom` also refuses when what is used and what is late are more than 3 times the limit together, with a message that says to try again in about an hour and a half. `used` stays without them. A completion looks at `used` only: its bytes were agreed to at the start.
  - `giveAddress` refuses in the same way when 20,000 of the person's addresses wait for the clean-up, for admins and without a limit too, since each costs time in the check.
  - The pass for late files, every 10 minutes, deletes what came to an address 20 minutes after it ended (60 minutes after the start for uploads, 15 for attachments), for a file that was still on its way. It deletes once more a day later, and then forgets the address.
- **Several schedules of one person** that download at the same moment can each fill the room that is left, until the check at the end refuses all but those that fit. Each download is bounded by `KARTA_UPLOAD_MAX_BYTES`, and at most four run at once.
- **Thumbnails** don't count. The routes look up at each request which one a layer or map has, so the one before is deleted as soon as a new one is set, and the last one with its layer or map, after the commit. What storage could not delete is left to the worker's clean-up.
- **A schedule's download** stops as soon as more has come than the person has left. The size is checked once more under the lock before the file is stored whole. The run fails with that reason and is not tried again before its next time.
- **Restoring** a deleted attachment asks for no room: it still counted.
- **Shown:** `GET /api/me/storage` answers `{used, limit}` (`limit` null for admins, or without one). `GET /api/users` has `storageUsed` for each person, and the `limit`.

### Webhooks (D-177)

What they send and how to check it is in [`webhooks.md`](../webhooks.md). The code is in `src/webhooks/`, the triggers in migration 0035.

- **Written with the change**: triggers on `layers`, `styles`, `maps`, `map_layers` and `jobs` insert a row into `webhook_deliveries` for each webhook that wants the event, in the change's own transaction. So a change by the worker is told too, and one that is rolled back is not. One transaction gives one message for each thing and event, however many statements a save takes; a layer or map made in it is only `created`.
- **They can't break or hold up a change**: an error becomes a warning in PostgreSQL's log. A webhook is locked `FOR KEY SHARE SKIP LOCKED`, which only its deletion conflicts with, and one being deleted is skipped. The functions run as their owner (`SECURITY DEFINER`, fixed `search_path`, not executable by anyone else), so `karta_worker` has no rights on webhooks but to delete old deliveries.
- **Data changes are gathered**: a `layer.data_changed` waits a minute, and a unique index makes the next change update the waiting row. That update locks the row until the change commits, and the sender skips locked rows, so a message never goes out before the change can be seen.
- **Waking** (D-274): triggers on `webhook_deliveries` and `webhooks` (migration 0073) send an empty `karta_webhooks` notification when a message is written, sent again or due earlier, and when a webhook is turned on or off. Every replica with the role `background` hears it on the connection of the job events. One query then says when the next message or lease is due, and the sender sleeps until then, a minute at most. It looks at once when the connection is back after a break, and every 3 seconds while it is down or while a due message can't be taken.
- **Sending** (`sender.ts`): a replica claims due rows in one statement (`FOR UPDATE SKIP LOCKED`), which counts the attempt and gives it a lease of a minute, and holds no transaction while it sends. If it dies, the row is due again after the lease: a message may arrive twice, never not at all. No lock between replicas is needed.
- **A slow receiver holds up nobody else**: at most 10 requests at once on a replica, 2 for one webhook, and 4 for all that are failing, after those that work.
- **The guard** (`net/safe-post.ts`): the checks of `safe-fetch.ts` and the allowlist of D-094, no redirects, 10 seconds, and the answer's body thrown away. The address is checked when it is saved and again at each request. Errors that are stored or logged never hold it.
- **Secrets** are made by Karta, encrypted with `KARTA_SECRETS_KEY` and returned once. When that key is changed, make a new secret for each webhook before the old key is removed.
- **Turned off by Karta** after a 410, or when a delivery is given up and nothing has worked for 5 days: `stopped_at` is set, and the audit log says so with the actor "Webhooks".
- **When the admin who set it up is one no longer**, a webhook goes on. `turnOffWebhooks` on `PATCH` and `DELETE /api/users/:id` turns off theirs in the same transaction (`src/webhooks/turn-off.ts`), and `createdByActiveAdmin` tells those that are left (D-224).

## Route groups and the service behind each

| Routes | Service | What the service does |
|---|---|---|
| Auth routes (`/api`: login, logout, session, tile-token exchange) | better-auth, token service | Email and password login and sessions. Exchanges a session or an API key for a short-lived tile token; this is where the database lookup happens |
| Admin routes (`/api`: layers, maps, basemaps, users, teams) | Schema registry | Introspects the PostGIS tables the app's role can read; keeps layers, maps, basemaps and metadata in the `karta` schema. New layers and maps are private, and new layers start in live mode with the starting style for their geometry type, read from the schemas package. The refresh action bumps a layer's revision and captures a table's columns again (D-132) |
| Data routes (`/api` items, OGC Features on `/ogc`) | Data service | Queries, with row rules as SQL filters in live mode. The item API also edits the features of upload layers (D-125) and of unlocked registered tables (D-192); OGC Features is read-only |
| Tile routes (`/ogc`: OGC Tiles, TileJSON) | Tile engine | Per layer: live `ST_AsMVT`, live with a cache keyed by layer revision and bounded by a maximum age, PMTiles/COG, or a proxied remote source |
| Style routes (`/ogc`: styles shaped like OGC API Styles) and delivery routes (`/pub`: assembled map styles, sprites, glyphs) | Style service | Assembles each map's style on top of its basemap from stored styles; serves sprites and glyphs |
| File redirect and proxy routes (`/pub`) | Tile engine | Checks permission and redirects to a fresh pre-signed URL; proxies remote layers when switched on |
| File and job routes (`/api`: uploads, job status) | Job service | Records jobs, enqueues work including purges, signs upload URLs |
| SPA fallback (`/*`, mounted last) | | Serves the admin SPA, the shared map viewer on `/m/*` and the preview of a draft on `/preview/*` |

The CMS item API and OGC Features are two URL shapes over the same data service.

## Dependencies

- All services use **PostgreSQL**, through Drizzle (D-039). Tile SQL is hand-written and runs through Drizzle's raw SQL.
- `karta-app` connects as the `karta_app` role (D-047), which has no DDL. In the data schema it reads, inserts, updates and deletes rows of the tables the worker creates, for feature editing (D-127), and never changes their structure. `statement_timeout` is set on each connection from configuration (D-050). Migrations run as `karta_owner`, under a PostgreSQL advisory lock.
- At start it waits up to two minutes for PostgreSQL (`src/db/wait.ts`, D-144), logging that it waits but never the URL: a Compose combination may start it before its database. A refused password or a missing database stops it at once. The image's health check allows for the wait.
- The catalog cache holds one extra direct connection for LISTEN.
- **Deadlocks**: a transaction that locks several rows goes through `transact` (`src/db/retry.ts`), which runs it again, twice at most, when PostgreSQL ends it to break a deadlock. Its work must do nothing that a rollback doesn't undo: no storage. The uploads' abort and delete call storage while they hold the row, so they don't use it.
- The tile engine and style service read **object storage** (sprite sheets and uploaded glyphs are streamed through `/pub`, D-065) through one storage module built on s3mini (D-056), `src/storage/`. Nothing else imports s3mini. Pre-signed URLs are signed for the public storage URL; signing is local and makes no request.
  - The module holds two s3mini clients: one on the storage endpoint sends the app's requests, the other is configured with the public storage URL and only signs. The host is part of the signature, and the storage checks it.
  - It covers rule 6's feature set: put, get with a byte range (an inclusive `{start, end}`), head, delete, multipart upload (parts of at least 5 MiB, aborted on failure), and pre-signed GET and PUT.
  - For browser uploads (D-060) it also starts a multipart upload, signs a PUT URL for each part, and completes or aborts the upload. The browser reads each part's ETag from the response, which bucket CORS exposes. Keys are relative to the prefix, and the module refuses keys that start with `/` or contain `.` or `..` segments.
  - ETags come back without quotes.
  - A refusal (403, or an unknown key) is a `StorageRefusedError` that names the action and the setting, never the key. S3 answers 403 for a missing file too when the key may not list everything, so the module then looks in the list. `refusals()` tries what karta-app needs without changing a file; `health.ts` runs it at the start and every hour, for the log and `storage` in the health routes ([D-221](../decisions/decision-log.md#d-221)).
- Jobs go to the **job queue**, [Workhorse](https://github.com/stablemates/workhorse), which is in the same PostgreSQL (D-279). Payloads carry ids only.
  - `src/jobs/queue.ts` is a small interface: add a run and cancel one, each in the caller's transaction. `src/jobs/workhorse.ts` does it with Workhorse's SQL functions. A replica with `tiles` alone has no queue.
  - `src/jobs/workhorse-schema.ts` installs or upgrades the schema `workhorse` at start, after the migrations and under their lock, and sets the rights and limits each time (D-280). It first checks that the role has the right `TEMPORARY` on the database. A changed limit, such as `KARTA_EXPORT_CONCURRENCY`, takes effect at that start. A replica that doesn't migrate checks that the schema fits its version.
  - Workhorse deletes finished runs after 14 days. The record that people see is `jobs`.
- **Uploads** (D-060): a publisher or an admin asks for an upload with the file's name, size, type and team (D-169). The app checks the size limit (`KARTA_UPLOAD_MAX_BYTES`, 2 GiB by default) and the allowed extensions, records the upload, and answers with one pre-signed PUT URL, or a multipart upload (16 MiB parts above 64 MiB) whose part URLs it signs in batches. Completing the upload checks the object's size and starts the ingest job. Cancelling or a failure aborts it. The key is `uploads/<upload id>/<cleaned file name>`.
- Signing an upload URL is a local computation; it does not call storage.
- Table, schema and column names from introspection are always quoted as identifiers.

## Tile performance

The framework does not decide tile speed. What does: the SQL (`ST_TileEnvelope`, zoom-dependent simplification, feature caps), connection pooling, and ETag and cache headers. Benchmark the live path against Martin as a baseline.

## Auth

better-auth with its Drizzle adapter (D-045). It is self-hosted, with no outside service.

- Its tables live in the `karta` schema. The role is a column of `users`: `admin`, `publisher`, `editor` or `viewer`. Teams, their members and permissions are kartaCMS tables (D-165).
- The first admin is created at first start from two env variables (`KARTA_ADMIN_EMAIL`, `KARTA_ADMIN_PASSWORD`), and only if no user exists. An advisory lock makes sure only one replica creates it.
- **A temporary first password** (D-259): with `KARTA_ADMIN_PASSWORD_TEMPORARY=true`, the seed sets `users.must_change_password`. While it is set, `guardApi` lets a session through to `GET /api/me` only, and `keyGate` refuses the person's API keys, the MCP server included: `403 password_change_required`. better-auth's routes come before the guard, so the session, the password change and sign-out stay open. The mark is read with the row that the session or the key needs anyway. `POST /api/auth/change-password` and a reset or invite link lift it in the transaction that stores the password, and refuse the temporary one again (`PASSWORD_UNCHANGED`, `password_unchanged`).
- Sign-up is disabled: admins create the other users. Passwords are at least 12 characters.
- Email (D-120): `src/mail/` (nodemailer) is the only code that sends mail. `POST /api/users` and `POST /api/users/:id/link` send the invite or reset email after the commit and answer the link with `delivery`: `null` (email off), `{status: "sent", to}` or `{status: "failed", to, error}`. `POST /api/password-resets` (no session) answers `202` for every address and, after answering, makes and emails a link for an active user; `404 email_off` without email. `GET /api/health` has `email: boolean`.
- Feature editing (D-125 to D-128, `src/data/write.ts`, `src/data/edit-input.ts`): `GET`, `PATCH` and `DELETE /api/layers/:id/items/:fid` and `POST /api/layers/:id/items`, on upload layers with a feature id, for admins, and for Editors and Publishers in a team with `write` (which needs `read`). The rows a person may edit are the union of the rules of the teams that grant `write`, which may be fewer than they read (D-166). Geometry is GeoJSON in WGS84, transformed to the column's SRID, made multi when the column is, and checked for family, range and validity (`400 invalid_geometry` with `reason`). Values are coerced by PostgreSQL (`jsonb_populate_record`; `400 invalid_value` with `attribute`). Items carry an `etag` (`md5` of the row) and `editable`, whether the caller may edit that row; `PATCH` and `DELETE` need `If-Match` (`428 etag_required`) and answer `412 edit_conflict` with `current` when the row changed or is one the caller doesn't read. A row they read but may not edit: `403 row_not_editable`. New values outside the rows they may edit: `403 out_of_scope`. After that come the fields' own rules (D-180, `src/data/form-rules.ts`, with the shared checks in `@karta/job-types/form-rules`): `422 rules_broken` with every problem, judged in SQL on the new row, all rules for a new feature and only those of changed values for an update; `?broken=true` on `items` and `items/count` finds the rows that break one, with the same SQL. One transaction, run again after a deadlock, locks the layer (`FOR NO KEY UPDATE`), makes the change, writes `karta.feature_edits` (with the API key's name and prefix, if one was used), bumps the revision and sends the NOTIFY; after commit a cached layer gets a `stale` purge and a published layer a `vector_tile_build`, unless one is already queued. Layer JSON carries `canEdit` and `editBlock`. `GET /api/layers/:id/edits` (whoever manages the layer) pages the log. OGC API Features stays read-only.
- Restore (D-181, `src/data/history.ts`): `GET /api/layers/:id/edits/:editId/restore` says what a restore would do (`action`, `laterEdits`, `leftOut`, the feature's `etag` or `null` when it is gone); `POST` to the same path puts the feature back to its state before that edit. It is an edit like the others: the same permission, row rules, transaction, log and jobs, through the same functions of `write.ts`, with a session or a write key. The caller says what they saw: `If-Match` with the `etag`, or `If-None-Match: *` for a feature that is gone (`428`, `412` as for edits). A deleted feature returns under its old id; one added by the edit is removed. Fields the layer no longer has, or whose type no longer takes the value unchanged, keep what they hold now and are named in `leftOut`; so are, for a deleted feature, the table's columns that the layer doesn't know (binary ones, and those added since its last refresh), which no log holds. Generated columns are never written nor named. A value kept as text by its type is compared as JSON: the spacing and key order of `json`, a `jsonb` null (which returns as an empty value) and array bounds other than 1 don't survive. The geometry comes from `before_geometry`, so SRID, Z, M and precision are exact. Refused with 409, in the plan already: `data_replaced` for an edit made on a table that a re-ingest has replaced, `edit_too_old` for one logged before the log held what a restore needs, `feature_id_changed`, `srid_changed`, and `nothing_to_restore` when nothing would change, naming what the layer can't take back. The first three are an edit's `restoreBlock` in the layer's history.
  - Whoever may edit a feature reads its own history at `GET /api/layers/:id/items/:fid/edits`, with names but no email addresses. Under a row rule a person sees, counts and restores only edits whose states, before and after, their rules let them read today; any other edit is `404 edit_not_found`. An area rule is judged on the logged geometry. A feature that is gone, or outside their rows, answers the same as one that never was, unless they deleted it themselves. Its last state must be within the rows they may edit, or the answer is `403 row_not_editable`, as for a feature that is still there.
- Registered tables (D-192, D-193): `GET` and `PUT /api/layers/:id/editing` (admins, never a key; `src/registry/table-editing.ts`) show what the table allows and unlock or lock it. The unlock names the `fingerprint` of the findings that were read (`409 findings_changed`, `409 cannot_unlock`) and is kept in `layers.editing` with the table's OID and the triggers seen. `src/registry/table-check.ts` reads the findings from the system catalogs: kind, inheritance, rules, row-level security, feature id, what `karta_app` may update, columns that must stay, and triggers on `UPDATE`. It takes no lock on the table, so a list of layers never waits for whoever holds one of them; only reading the triggers may (`409 table_busy`), and locking works even then.
  - Every save, preview and restore takes the table's `ACCESS SHARE` lock first and then checks again, so neither row-level security nor another table under the name can come in between. It fails with `409 not_editable` when the layer is `locked` or `paused` (`editBlock`).
  - A change locks the layer and then the row (2 seconds at most for each, `409 row_busy`; only a row the caller may edit, with the etag they sent), updates, makes deferred constraints speak (`SET CONSTRAINTS ALL IMMEDIATE`) and reads the row again. A trigger that dropped or refused it is `409 change_refused` with `reason`; a column that must stay is `400 read_only_field`; adding or deleting is `409 change_only`.
  - A restore walks the feature's edits from the chosen one on: each field goes back to its value from before the first of them that changed it. A field whose value isn't what Karta left is in the plan's `changedElsewhere` and stays, unless the request's `overwrite` names it. `onlyElsewhere` says that nothing else would go back. A row that is gone is `409 feature_gone`.
  - What hangs off a feature (attachments, imports) asks `structuralEditBlock`, which never opens for a registered table; `target()` in `write.ts` refuses one unless its caller says `change`.
- Catalogue (D-122 to D-124, `src/catalogue/`): `GET /pub/catalogue` (`q`, `type`, `keyword`, `sort`, `limit` ≤ 48, `offset`; strict, `400 invalid_query`; `counts` of every listed map and layer, D-150) and `GET /pub/catalogue/layers/:slug` (metadata, absolute links for developers, public maps using it), both `404 catalogue_off` while the setting is off. Listed: public maps, and public layers the tile path serves. `GET`/`PATCH /api/settings/catalogue` (admins; the setting is cached 10 s per replica). The look (D-199): `POST /api/settings/catalogue/images/{logo,hero}` stores `catalogue/<new id>.<type>` (≤ 512 KiB, ≤ 1 MiB) and answers its name for the `PATCH`; `GET /pub/catalogue/images/:name` serves those that the pages show now; `GET /api/settings/catalogue/items` lists for the preview and to choose what to feature (`q`), also while it is off. `look`, with the links, is in the answer of `GET /pub/catalogue` and in the head of `/explore*`; `about` and `featured` (D-200) are only in the answer without a search, filter or offset. Descriptions are Markdown (D-201): stored and answered as written, and without marks in head tags (`plain.ts`). `keywords` on layers and maps (`PATCH /api/layers/:id`, `PUT`/`PATCH /api/maps/:id`), `contact` on layers; changing them bumps no revision. `PUT /api/{maps,layers}/:id/thumbnail` (PNG, JPEG or WebP by magic bytes, ≤ 512 KiB; `400 invalid_image`, `413 file_too_large`) stores `thumbnails/<new id>`, for whoever may edit the map or manages the layer; `GET /pub/thumbnails/:id` streams it while a public item points at it; `GET /api/maps/:id/thumbnail` streams a map's to whoever may read the map, whatever its visibility, for the panel (`panelThumbnailUrl`, D-152). `src/spa.ts` puts title, description, Open Graph and Twitter tags and a canonical link into viewer.html for `/explore*` and `/m/*`, `noindex` unless the catalogue is on; `/robots.txt` and `/sitemap.xml` are served with the SPA. Only what is public and `listed` counts (D-208): `PUT /api/maps/:id/listing` and `/api/layers/:id/listing`, for admins; what an admin makes public is listed at once.
- Rate limits (D-121): an in-memory fixed-window limiter keyed by the client address (`KARTA_TRUST_PROXY`): sign-in 10 a minute, other `POST /api/auth/*` 60 a minute, forgot password 10 an hour per address and 3 an hour per email address (the latter answers 202 and sends nothing). `POST /api/invitations/{token}` 10 a minute. A client is an IPv4 address or an IPv6 /64. After 30 wrong passwords for one email address in 10 minutes, each client has 3 tries in 5 minutes for it: slower, never locked (D-223, `src/net/sign-in-limit.ts`). Over a limit: `429 rate_limited` with `Retry-After`. better-auth's limiter is off.
- Session cookies are signed with `KARTA_AUTH_SECRET`. better-auth's endpoints sit under `/api/auth/*`, only those that Karta uses (`OPEN_ROUTES` in `src/auth/auth.ts`, D-223); `/api/health` and those endpoints are the only `/api` routes open without a session.
- A disabled user cannot start a session, and their existing sessions stop working at once: each `/api` request reads the user, role and teams with the session.
- Requests that change anything (any method but GET, HEAD and OPTIONS) are refused when their `Origin` is not the public app URL. What else each needs is in [Who may call what](#who-may-call-what-d-171).
- Roles are code, and a new install has no teams.
- Users and teams (`src/users/`, `src/teams/`, admins only): `POST` and `PATCH /api/users` take `role` and `teamIds`, which replaces the whole set. `/api/teams` lists, makes, changes and deletes teams, with `canMakePublic` (D-170, off by default); `GET /api/teams/:id` adds the members and shared maps, `GET /api/teams/:id/permissions` the layers, and `PUT` and `DELETE /api/teams/:id/members/:userId` add and remove one person. More than 20 teams for one person: `422 too_many_teams`. Deleting a team takes its memberships, permissions and map shares with it. Permissions are set per layer: `PUT` and `DELETE /api/layers/:id/permissions/:teamId`. `manage: true` with a row rule answers `manage_needs_whole_read` (409), and a new row rule takes `manage` away (D-169). `GET /api/me` answers the role, its `abilities` and the teams; the panel shows and hides things by ability.
- Several teams (D-166, `src/tiles/access.ts`): each team is judged alone, then the results are joined. Whole-layer read wins over a row rule, and rules join with OR, de-duplicated and in a fixed order. `export`, `write` and `manage` count only the teams that grant them.
- Deleting a person (`DELETE /api/users/:id`) deletes the account alone; with `data=true` also the data that is theirs alone (D-197). `src/users/data.ts` works out what that is, for `GET /api/users/:id/data` and for the deletion (`src/users/deletion.ts`) alike.
  - The request sends the `fingerprint` of that answer, and `othersMaps=true` when other people's maps lose layers (else `409 used_by_others`). Anything else than was shown: `409 data_changed`. A repeat sends `continue=true`, which is refused with `409 deletion_ended` when no deletion is under way, as after an admin enabled the user.
  - The first transaction checks, stores the approval in `instance_settings` (`person_deletion:<user id>`), disables the account and ends its sessions and keys. Then jobs, schedules and uploads are stopped, and maps, layers, files, exports, the team and the account go, through the services that delete them by hand. Each of those transactions, and each cancelled job, first locks the approval, checks that the admin still is one, and judges the item again under its lock.
  - A request stops after about 15 seconds with `202` and what is left. A step that failed answers `503 deletion_stopped`. Both go on with the same request and `continue=true`. Drop jobs that failed are sent again before the account goes.
  - Job rows stay, as when deleting by hand. An aborted upload keeps its row for 7 days, because a file may still arrive for it; then the late-file pass of the clean-up removes it, once it belongs to nobody. A file that a schedule fetched for a layer that stays is left alone.
- kartaCMS signs tile tokens itself: HS256 JWTs with audience `karta-tiles`, carrying the user, their team ids, an admin flag, an optional list of layer ids and, for a map token, the map id. A map token carries no teams and is never an admin token. A token keeps its teams until it expires. better-auth's JWT plugin keeps its keys in the database, which the tile path must not read.
- The token-signing secret (`KARTA_TILE_TOKEN_SECRET`) is one env value shared by all replicas. A second, previous value (`KARTA_TILE_TOKEN_PREVIOUS_SECRET`) is accepted for verification only, so the secret can be rotated without invalidating live tokens. Lifetime: `KARTA_TILE_TOKEN_TTL_SECONDS`, 300 by default.
- Sign-in through one provider (D-137, D-194) is another way to obtain the same session; see Single sign-on below.
- Sign-in cookies are bound to the exact host when the public app URL is HTTPS (D-257, `cookieSettings` in `src/auth/auth.ts`): `__Host-karta.session_token`, `__Host-karta.state` and `__Host-karta.dont_remember`, each with `Secure`, `Path=/` and no `Domain`. Over plain HTTP they keep better-auth's names (`better-auth.session_token`…) without `Secure`. Nothing in Karta reads a cookie by its name; better-auth does.

### Single sign-on (D-137, D-167, D-194)

- One provider, from `KARTA_SSO_*` only (`src/config.ts`, `src/auth/sso.ts`): better-auth's generic OAuth plugin with the authorization code, `state` and PKCE. `KARTA_SSO_TYPE` is the provider id too, so the redirect URI is `<app>/api/auth/callback/<type>`:
  - `oidc`: discovery from `<issuer>/.well-known/openid-configuration`; the ID token verified against the provider's JWKS, issuer and audience.
  - `github` and `oauth2` (D-194, `src/auth/sso-profile.ts`): Karta exchanges the code and reads the profile itself, with 10 seconds and 1 MiB at most and without following redirects. `oauth2` takes the addresses and the names of the profile's fields from the settings; `github` knows them, and reads the primary address with whether it is verified from `/user/emails`.
- `GET /api/health` names it in `sso: {type, name}` (null when off); the sign-in page shows "Sign in with <name>" above the password form, which always stays. `POST /api/auth/sign-in/social` (`provider`: the type) answers the provider's URL and is rate-limited with sign-in. A refused sign-in comes back to `/login?error=` with `signup_disabled`, `account_not_linked`, `email_not_verified`, `email_not_found`, `email_not_valid`, `unable_to_get_user_info`, `invalid_code`, `unable_to_create_session` or `unable_to_create_user`.
- Who someone is: the provider's own unchanging id (`sub`, GitHub's numeric `id`), never a login name or the address. `accounts` holds it after the provider's address (the issuer, or the profile address with the id's field), so a change of provider can't open someone's account to another person with the same number; people are then matched by verified address once more. Each id is there once, and each person once for a type. The provider's tokens are never stored or logged, and better-auth's own routes for linking and tokens are off. An ID token sent without the redirect is refused (D-223).
- Linking: the first sign-in finds the user by email and adds an account of that type when the provider says the address is verified, or with `KARTA_SSO_TRUST_EMAIL=true`. Later sign-ins find the account by its id. A new person needs a verified address too.
- Just in time (`KARTA_SSO_CREATE_USERS`, off): better-auth's `user.create.before` hook, which only these users pass through (Karta inserts every other user itself), gives the mapped role or `KARTA_SSO_DEFAULT_ROLE` (`publisher`, `editor` or `viewer`).
- A team of one's own (`KARTA_SSO_NEW_USER_TEAM=personal`, D-195, `src/teams/personal.ts`): made in the transaction that makes the person and their account, named after them, and marked by `teams.personal` and `teams.personal_user_id`. Only admins and its members see it. The team map never finds it by name. With `KARTA_SSO_NEW_USER_TEAM_PUBLIC=true` it "can make public". Public maps of people with such a team carry `KARTA_PERSONAL_MAP_NOTE` as `karta:note` in their style, and the viewer shows it beside the page (D-208).
- Groups to roles and teams (`KARTA_SSO_ROLE_CLAIM` with `KARTA_SSO_ROLE_MAP`, `KARTA_SSO_TEAM_MAP` or both). A name in the role map or the default role that is not one of the four, or a default role of `admin`, stops the start. `mapProfileToUser` reads the claim once per sign-in and keeps the result for that sign-in's hooks (in memory, for that request only, with the provider's subject; the person is the one that subject's account belongs to, never one with the same email, and a password sign-in never sees them). `session.create.before` then applies both, in a transaction with the catalog NOTIFY.
  - Role: the first mapped group wins, unless it would demote the last active admin (logged, role kept). No mapped group: the default role, or no session.
  - Teams: every mapped group counts. The person is added to and removed from only the teams the map names; other memberships stay. A team that doesn't exist, or one over the limit of 20, is logged and skipped.
  - Password sign-ins touch neither.
- A disabled user is refused before anything else. Signing out ends Karta's session, not the provider's.
- Someone removed only at the provider keeps their open session and their API keys (D-172). Disable them in Karta too.

## Diagram: components

```mermaid
flowchart TB
  auth["Auth and permissions middleware<br/>sessions on /api; tile tokens, API keys on /ogc and /pub"]
  cache["Catalog cache, in memory<br/>layers, permissions, map membership, API keys"]
  subgraph routes["Route groups"]
    r_auth["Auth routes<br/>login, tile-token exchange"]
    r_admin["Admin routes"]
    r_data["Data routes<br/>/api items (read, edit), OGC Features (read)"]
    r_tile["Tile routes on /ogc<br/>OGC Tiles, TileJSON"]
    r_style["Style routes on /ogc,<br/>styles, sprites, glyphs on /pub"]
    r_file["File redirect and proxy on /pub"]
    r_job["File and job routes"]
    spa["SPA fallback, mounted last"]
  end
  subgraph services["Services"]
    authsvc["better-auth, token service"]
    registry["Schema registry"]
    data["Data service"]
    tile["Tile engine"]
    s_style["Style service"]
    job["Job service"]
  end
  pg[("PostgreSQL + PostGIS")]
  s3[("S3-compatible storage")]
  remote["Remote server"]
  auth -->|"reads, no round trip"| cache
  auth --> r_auth
  auth --> r_admin
  auth --> r_data
  auth --> r_tile
  auth --> r_style
  auth --> r_file
  auth --> r_job
  r_auth --> authsvc
  r_admin --> registry
  r_data --> data
  r_tile --> tile
  r_style --> s_style
  r_file --> tile
  r_job --> job
  authsvc -->|"users, sessions, API keys"| pg
  registry -->|"catalog, config, revision bumps"| pg
  data -->|"queries"| pg
  tile -->|"ST_AsMVT, tile cache, revision in the same statement"| pg
  tile -->|"layer config, permissions"| cache
  s_style -->|"styles as JSONB"| pg
  job -->|"jobs table and job queue"| pg
  pg -.->|"NOTIFY on catalog changes"| cache
  tile -->|"range reads"| s3
  s_style -->|"sprites, glyphs"| s3
  tile -->|"proxied requests, when switched on"| remote
```
