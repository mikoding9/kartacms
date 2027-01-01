# Tile request flow

Every tile request starts the same way (D-044):

1. The client asks for a tile in OGC order: `.../tiles/WebMercatorQuad/{tileMatrix}/{tileRow}/{tileCol}`, which is z/y/x. TileJSON's `tiles` template points at this same endpoint, written `{z}/{y}/{x}`. There is no second z/x/y endpoint.
2. `karta-app` identifies the caller with no database round trip:
   - **Tile token**: a short-lived signed token (about 5 minutes) carrying subject, team ids, an admin flag, scope (a map id or layer ids) and expiry. It is verified by signature and expiry only. First-party clients get one from the exchange endpoint under `/api` and refresh it before it expires.
   - **API key**: accepted directly for third-party clients such as QGIS, and resolved through an in-memory cache of key hash → grants (TTL about 60 s, invalidated by NOTIFY on revoke).
   - **Nothing**: allowed for public layers and maps.
   - Admin sessions are never accepted here.
3. The layer's configuration, mode, visibility, permissions, row filters and map membership come from the in-memory catalog cache. With a map-scoped token, the tile engine checks that the layer belongs to that map.
4. `?map=<slug>` names the map the request comes through (D-071). It is resolved from the cache; an unknown slug counts as absent, and so does a map that the caller can't read (D-223).
5. A tile, a page of features, a search or a total that needs the database takes a turn (`src/db/public.ts`, D-223). Such queries have a part of the connections to themselves, at most seven in ten, and end after `KARTA_PUBLIC_QUERY_TIMEOUT_SECONDS`. Whoever finds no free connection waits in a queue in memory, fairly between client addresses, for as long at most. Then the answer is 503 with `Retry-After`. What waits for a client that has gone is dropped, and a live tile that is being drawn for it is stopped in PostgreSQL (`src/db/cancel.ts`, D-250). A tile for the cache is finished, since the next visitor gets it too. The cancel costs a tile no round trip: it is sent only when someone leaves, over the other pool.

Revocation is bounded: a revoked key or changed permission takes effect within the token lifetime at worst, usually within seconds.

## Sharing a map (D-071 to D-073)

- An assembled map style (`/pub/maps/{slug}/style.json`) adds `map=<slug>` to every tile URL. Its tiles are then read through the map.
- **A public map** needs no credential. The private layers it opens become readable through it, and only through it: a tile request without `?map=` still gets 404. An admin makes a map or a layer public. So does a publisher: a layer that a team of theirs manages, or their own map of such layers, when that team may make things public (D-170). The tile path sees the visibility and the cached list of layers the map opens (`maps.opened_layer_ids`): an admin's map opens every layer on it, a publisher's only those they could make public themselves. Any other layer reads through the map as if it were private, so a team that makes its layer private closes it on other people's maps too. A row rule never applies through a public map, so only an admin can open a map with a layer that has one.
- **A private map** is read with a map token, a map key, an admin token, or an active admin's personal key. Its owner reads it too (D-085), with a token or personal key, but then its layers are read through the owner's teams, row rules included: an owner's map is not sharing.
- **A private map shared with a team** (D-133) is read by that team's members, with a token or personal key. Through the map, a layer the team has a permission on reads as that permission, row rule included; a layer it has none on reads whole only when an admin's share grants that layer (D-168), and not at all otherwise, as when the owner made the share or the team lost its permission since. What the person's other teams allow is joined to it (D-166). The shares come from the cached map (team id → the layers its share grants), so the check needs no lookup (D-044).
- **The viewer** (`/m/{slug}`) exchanges a key from the link's fragment for a map token at `POST /api/tile-tokens`. Without a key, when the map isn't public, it exchanges the signed-in user's session instead, for a map shared with one of their teams (D-133). The token's expiry is the earlier of the token lifetime and the key's expiry.

## Endpoints and responses on `/ogc`

OGC API – Tiles 1.0 (Core, tileset, tilesets-list, geodata-tilesets, MVT, OpenAPI 3.0), with the WebMercatorQuad tile matrix set of OGC 2D-TMS 2.0. The collection id is the layer slug.

| Path | What |
|---|---|
| `/ogc`, `/ogc/conformance`, `/ogc/api` | Landing page, conformance classes, OpenAPI document |
| `/ogc/tileMatrixSets/WebMercatorQuad` | The tile matrix set, zoom 0 to 24 |
| `/ogc/collections`, `/ogc/collections/{slug}` | Only the layers the caller can read |
| `/ogc/collections/{slug}/tiles/WebMercatorQuad` | Tileset metadata; `?f=tilejson` gives TileJSON 3.0 |
| `/ogc/collections/{slug}/tiles/WebMercatorQuad/{z}/{y}/{x}` | The tile, `application/vnd.mapbox-vector-tile` |

- **Credentials**:
  - A tile token: `Authorization: Bearer <token>` or `?token=`.
  - An API key (D-072): `Authorization: Bearer karta_…` or `?api_key=`. A bearer value that starts with `karta_` is a key; anything else is a token.
  - Two different credentials in one request are refused.
  - TileJSON and styles repeat `?map=`, `?token=` and `?api_key=` from their own URL in their tile URLs. A header credential is never written into a document.
  - Any signed-in user gets a token from `POST /api/tile-tokens` (body optionally `{"layers": [ids]}` to narrow it). An API key gets one there too, without a session.
  - An admin can ask for `{"asTeam": <team id>, "layers": [one id]}`: a token that reads that layer as someone in only that team, for the "View as a team" preview (D-084).
- **`?map=<slug>`** (D-071) is read on `/ogc/collections/{slug}` and every route under it (tiles, tileset metadata, styles), and on `/pub/layers/{slug}/style.json`. One helper, `mapFromQuery`, resolves it for all of them. It is not applied to the `/ogc/collections` list.
- **Who reads what**, all in `layerAccess` (`src/tiles/access.ts`), which answers no, the whole layer, or the rows a rule allows:
  1. A public layer: anyone, whole.
  2. Through `?map=`, when the map holds the layer: anyone if the map is public and opens the layer (D-170); else a token or map key for that map. Whole: sharing a map shares its layers (D-071). A layer a public map doesn't open falls to the rules below.
  3. A token without a map: an admin's reads every layer whole; any other reads the union of what its teams allow (D-083, D-166). A team gives the whole layer or the rows of its rule; the whole layer wins, and rules join with OR. Either way within the token's layer list.
  4. A map token or map key, without `?map=` or through another map: the layers of its own map. QGIS reads them this way.
  5. A personal key, while its user is active: as the user, as in 3, with their role and teams from the catalog cache.
  6. Nothing else.
  - A row rule on a layer that is not live, or one that no longer fits the layer's attributes, gives nothing from that team (fail closed, D-086); other teams still count.
  - Permissions and their parsed rules come from the catalog cache, so this adds no database round trip (D-044).
- **The collections list** shows the layers the caller can read by these rules, except through a map. A public layer that no admin lists (D-208) is in it only for someone who could read it if it were private; its own address answers everyone (D-223).
- **Status codes**: an unknown layer and a layer the caller cannot read get the same 404, so private layers do not leak. A bad or expired token gets 401 with `WWW-Authenticate: Bearer error="invalid_token"`. A malformed, unknown, revoked or expired key gets the same 401 with body `error: "invalid_api_key"`. A malformed index gets 400; a tile outside the zoom range or the matrix gets 404; an empty tile gets 204. When the database has too much to do, or a query takes too long, the answer is 503 with `Retry-After` (D-223). Errors of `/ogc` and `/pub` carry `Cache-Control: no-store`.
- **Compression**: `karta-app` gzips a tile of 1 KB or more itself for a client that accepts it, and marks its ETag as weak (D-218). A cached tile is stored gzipped at any size, and compressed only once (D-249). A proxy in front has nothing left to do.
- **Caching**: the ETag is a hash of the tile bytes, and `If-None-Match` gets 304. `Cache-Control` is `public, no-cache` for a public layer, or a private layer read through a public map that opens it. Otherwise it is `private, no-cache` plus `Vary: Authorization`. Either way clients revalidate and see edits made outside kartaCMS.
- **CORS**: `Access-Control-Allow-Origin: *`. Tokens and keys are bearer credentials, never cookies.
- The tileset metadata advertises tile matrix limits from the stored extent, but tiles outside them are served (empty), because the extent can be out of date when the table is edited outside kartaCMS.

## Features on `/ogc` (D-087 to D-089)

OGC API Features (Part 1 Core, GeoJSON and OpenAPI 3.0; Part 2 CRS; Part 3 Queryables, Queryables as Query Parameters and Filter, with CQL2) sits beside the tiles, over the data service (`src/data/`). The admin panel's data table reads the same service through `/api/layers/:id/items`, with the same filters, a rule in the row-rule language, and sorting (D-163, D-164).

| Path | What |
|---|---|
| `/ogc/collections/{slug}/items` | A page of features, `application/geo+json` |
| `/ogc/collections/{slug}/items/{featureId}` | One feature |
| `/ogc/collections/{slug}/queryables` | The attributes that can be filtered on, as JSON Schema |

- **Which layers**: vector layers from a table or an upload, in every mode. Features always come from the source table, so a cached or published layer's features can be newer than its tiles.
- **Access**: the same credentials, `?map=` and `layerAccess` as tiles, so the same 404s. A row rule is compiled into the query with the same compiler.
- **Parameters**: `limit` (default 10, at most `KARTA_FEATURES_MAX_LIMIT`, 10,000 by default; a larger value is cut; a page also ends before its features come to more than 10 MiB, with a next link, D-223), `bbox` with `bbox-crs`, `datetime` on the layer's time attribute (without one it matches everything), `crs`, `?<attribute>=<value>` equality filters on the queryables, `filter` with `filter-lang` and `filter-crs`, and `cursor` from the `next` and `prev` links. Anything else is refused with 400.
- **CQL2 filters** (D-162, `src/filters/`): `cql2-text` is parsed to the JSON form, the JSON form is checked against the queryables and becomes a filter tree, and the row-rule compiler makes the SQL. The filter is ANDed with the row rule as a condition of its own. For example `?filter=population > 50000 AND name LIKE 'San%'`.
- **Coordinate systems**: CRS84 by default, EPSG:4326 in latitude/longitude order, EPSG:3857, the storage CRS, and any listed in `KARTA_FEATURES_EXTRA_CRS`. The response says which in `Content-Crs`.
- **Ids and paging** (D-089): the feature id is the layer's single-column primary key, or a unique column an admin picks. Pages follow the id (keyset), so deep pages stay fast. A layer without an id pages by offset up to 100,000, and `/items/{featureId}` answers 404.
- **The query** is one SQL statement per page: the bbox filter in the table's own SRID, the attribute, time and row filters, and the page's GeoJSON built in PostgreSQL. Coordinates are rounded to 7 decimals in degrees and 3 in metres. `numberMatched` is left out.
- **Caching**: a weak ETag from a hash of the body, `If-None-Match` answers 304, and `Cache-Control` as for live tiles.

## Mode 1: live from PostGIS

1. The tile engine builds one SQL query: tile envelope transformed into the table's coordinate system, zoom rules, the caller's row filter.
   - A row rule (D-084) is compiled into the same statement (`src/permissions/compile.ts`): attribute names quoted as identifiers, values bound as parameters with a fixed cast per type family, a polygon transformed once into the table's SRID. A tile narrowed by a rule is never stored in the tile cache and is `private, no-cache`.
   - The bounding-box filter runs in the table's own SRID, so its GiST index is used. For other SRIDs the envelope is densified before it is transformed; at zoom 0 there is no filter.
   - Geometries are clipped to the buffered tile in the source SRID before the transform to Web Mercator, so data reaching the poles does not break the transform.
   - Polygons under a pixel are thinned in a layer of more than about 100,000 rows, below zoom 12 (D-241).
2. PostGIS runs `ST_AsMVT` on the user table. The MVT layer name is the layer slug. An integer primary key becomes the feature id (and is not repeated as a property). Other key types are properties. json and jsonb columns are sent as JSON text. Timestamps are rendered in UTC.
3. The client gets the tile with an ETag that is a hash of the tile bytes. Edits made outside kartaCMS therefore never hide behind an old ETag (D-042).

Live is the only mode with row-level rules (D-043).

## Mode 2: live with a tile cache

1. The tile engine looks the tile up by layer, z/y/x and the layer's current revision. The revision is read from `karta.layers` in the same statement, so an old tile is never found under a new revision.
2. **Hit**, and younger than the layer's maximum age: the cached tile goes straight back, gzipped as it is stored, or unpacked for a client that doesn't accept gzip (D-249). A request whose `If-None-Match` matches the stored ETag gets a 304 without the bytes.
3. **Miss**, or older than the maximum age (**stale**): PostGIS runs `ST_AsMVT`, `karta-app` gzips the tile and stores it in the cache under the revision read in the same statement, unless that has changed since, then returns it. Empty tiles are stored too.
   - What to draw (table, columns, slug) comes from the catalog cache, which can lag behind the database for a moment. So the same statement compares it with `karta.layers`, and a tile drawn from replaced data or with other attributes is returned but not stored (D-223).

The ETag is a hash of the tile's plain bytes, stored with the tile. Responses keep `no-cache`, so clients revalidate every time, and carry `X-Karta-Cache: hit`, `miss` or `stale` (D-074). When two requests miss the same tile at once, both render it and the last write wins.

Every vector layer from a table or an upload can be cached. A cached layer must have a maximum age, from 1 minute to 30 days (1 hour by default). Switching mode does not bump the revision; leaving cached mode enqueues a purge.

The cache is an unlogged table in PostgreSQL. Exactly four things bump the layer revision, in the same transaction as the change: a re-ingest, a change to layer configuration that alters tile contents (an added, renamed or removed field too, D-178), the refresh action (D-051), and a saved feature edit (D-126). Old tiles stop being served at once.

The maximum age bounds how long an edit made outside kartaCMS can stay hidden when nobody presses refresh. The purge task only reclaims space (D-076). Cached layers have no row rules, so the key is layer + revision + z/y/x.

## Mode 3: published PMTiles or COG

Through `karta-app`:

1. The tile engine takes the layer's current build from the catalog cache.
2. It finds the tile's byte range in the PMTiles directory, which it holds in memory (an LRU per build, bounded by `KARTA_PMTILES_CACHE_BYTES`).
3. It does a range read of just that tile from object storage.
4. The client gets the tile with a weak ETag derived from the build and the tile, and `no-cache`, so a republish reaches it at the next revalidation. Styles name the build in the tile addresses (`?build=<id>`); a tile that everybody may read, asked for under the build that answers, may stay in the browser for a week (D-242). Tiles are sent gzip-compressed as built, and decompressed only for clients that do not accept gzip (D-079).

Above the build's maximum zoom the route answers 404; TileJSON and styles give the build's zoom range, so clients overzoom. Styles keep `/ogc` tile URLs for published layers, as for the other modes.

Version 1 publishes vector layers as PMTiles. COG comes with raster layers (D-077). A layer becomes published only when a build succeeds, and stays a snapshot until it is rebuilt (D-078).

After a publish, a replica may serve the previous build until its catalog cache is invalidated. Cleanup deletes a superseded build only after a grace period, 24 hours by default and never shorter than the catalog-cache TTL or the signed-URL lifetime (D-052).

Shortcut: a client's `pmtiles://` or `cog://` protocol sends range requests straight to storage or a CDN, and `karta-app` is not involved. COG will always be read this way.

- Every file, public or private, is reached through a stable `karta-app` address on `/pub`: `GET /pub/layers/:slug/build.pmtiles`. On each request `karta-app` checks permission (none for a public layer), creates a short-lived S3 pre-signed URL (`KARTA_SIGNED_URL_TTL_SECONDS`), and answers with a redirect to it. The address never goes stale, and the app handles no file bytes (D-080).
- Files are not read straight from the bucket, even for public layers: that would need a bucket policy (rule 6).

Requirements for signed URLs:

- Sign for the public storage hostname, not the internal one.
- The bucket's CORS rules must allow the `Range` request header and expose `Content-Range` and `ETag`.
- A signed URL grants the whole file, so a published layer has layer-level permission only. Switching a layer that has row rules to published removes the rules, after an explicit confirmation, and fails closed: each affected team loses access unless the admin grants it whole-layer read (D-043, D-055). Only an admin can do it (D-169).

## Remote layer, with proxying switched on

The proxy is served on `/pub`, at `/pub/layers/{slug}/tiles/{z}/{x}/{y}` (D-092).

1. Access is checked as for other tiles, from the catalog cache: tile token, API key, `?map=`, the layer's visibility and team permissions. Row rules do not apply to remote layers (D-096).
2. kartaCMS builds the upstream request itself from the stored template and the tile coordinates (for WMS, the bounding box in EPSG:3857). It then applies the admin's query and header rules, filling in the decrypted secret where a rule says `{secret}` (D-093). Nothing else from the client reaches the remote server.
3. The request goes through the outbound guard: internal addresses are refused unless the operator allows them (D-094), every redirect is checked, a request with a secret never follows one to another server, and there are timeouts, a size cap and a limit on requests per remote host.
4. The remote server answers. kartaCMS checks the content type and size, and passes the tile on with the remote ETag and caching time (at most a day, `private` for a private layer). A remote PMTiles file is read by range on the server and served as tiles.
5. The client gets the tile and never sees the secret. Failures answer 502, 503 or 504 without the remote address.

With proxying off, which is the default, the browser reads the remote server directly and `karta-app` is not involved. kartaCMS then only decides which styles and maps list the layer.

## Diagram

```mermaid
flowchart TD
  client["Map client"]
  entry["karta-app: auth and tile routes<br/>token checked by signature and expiry,<br/>key, ?map= and layer config from the catalog cache"]
  client -->|"z/y/x + tile token, API key or nothing"| entry
  entry -->|"mode 1: live"| live["Tile engine builds one SQL query<br/>with the caller's row filter"]
  live --> mvt1["PostGIS runs ST_AsMVT"]
  mvt1 --> out["Client gets the tile with an ETag"]
  entry -->|"mode 2: cached"| lookup["Tile engine looks up layer, z/y/x,<br/>current revision in the same statement"]
  lookup --> hit{"In the cache and<br/>younger than max age?"}
  hit -->|"yes"| out
  hit -->|"no"| mvt2["PostGIS runs ST_AsMVT, tile is stored"]
  mvt2 --> out
  entry -->|"mode 3: published"| range["Tile engine finds the byte range<br/>in the current build's PMTiles directory"]
  range --> s3["Range read from object storage"]
  s3 --> out
  entry -->|"remote layer, proxy on"| rewrite["Tile engine fills in the secret, rewrites the request"]
  rewrite --> remote["Remote server"]
  remote --> out
  client -.->|"public or signed URL: pmtiles:// and cog:// range reads"| direct["Object storage or CDN, directly"]
  client -.->|"remote layer, proxy off"| remote
```
