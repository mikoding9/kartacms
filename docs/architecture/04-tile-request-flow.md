# Tile request flow

Every tile request starts the same way (D-044):

1. The client asks for a tile in OGC order: `.../tiles/WebMercatorQuad/{tileMatrix}/{tileRow}/{tileCol}`, which is z/y/x. TileJSON's `tiles` template points at this same endpoint, written `{z}/{y}/{x}`. There is no second z/x/y endpoint.
2. `karta-app` identifies the caller with no database round trip:
   - **Tile token**: a short-lived signed token (about 5 minutes) carrying subject, role, scope (a map id or layer ids) and expiry. It is verified by signature and expiry only. First-party clients get one from the exchange endpoint under `/api` and refresh it before it expires.
   - **API key**: accepted directly for third-party clients such as QGIS, and resolved through an in-memory cache of key hash → grants (TTL about 60 s, invalidated by NOTIFY on revoke).
   - **Nothing**: allowed for public layers and maps.
   - Admin sessions are never accepted here.
3. The layer's configuration, mode, visibility, permissions, row filters and map membership come from the in-memory catalog cache. With a map-scoped token, the tile engine checks that the layer belongs to that map.

Revocation is bounded: a revoked key or changed permission takes effect within the token lifetime at worst, usually within seconds.

## Endpoints and responses on `/ogc`

OGC API – Tiles 1.0 (Core, tileset, tilesets-list, geodata-tilesets, MVT, OpenAPI 3.0), with the WebMercatorQuad tile matrix set of OGC 2D-TMS 2.0. The collection id is the layer slug.

| Path | What |
|---|---|
| `/ogc`, `/ogc/conformance`, `/ogc/api` | Landing page, conformance classes, OpenAPI document |
| `/ogc/tileMatrixSets/WebMercatorQuad` | The tile matrix set, zoom 0 to 24 |
| `/ogc/collections`, `/ogc/collections/{slug}` | Only the layers the caller can read |
| `/ogc/collections/{slug}/tiles/WebMercatorQuad` | Tileset metadata; `?f=tilejson` gives TileJSON 3.0 |
| `/ogc/collections/{slug}/tiles/WebMercatorQuad/{z}/{y}/{x}` | The tile, `application/vnd.mapbox-vector-tile` |

- **Credentials**: `Authorization: Bearer <tile token>` or `?token=`. TileJSON fetched with `?token=` repeats it in its `tiles` template. Any signed-in user gets a token from `POST /api/tile-tokens` (body optionally `{"layers": [ids]}` to narrow it).
- **Who reads what (Milestone 1)**: public layers, anyone. Private layers, admin tokens only, until role permissions arrive.
- **Status codes**: an unknown layer and a layer the caller cannot read get the same 404, so private layers do not leak. A bad or expired token gets 401 with `WWW-Authenticate: Bearer`. A malformed index gets 400; a tile outside the zoom range or the matrix gets 404; an empty tile gets 204.
- **Caching**: the ETag is a hash of the tile bytes, and `If-None-Match` gets 304. `Cache-Control` is `public, no-cache` for public layers and `private, no-cache` plus `Vary: Authorization` for private ones, so clients revalidate and see edits made outside kartaCMS.
- **CORS**: `Access-Control-Allow-Origin: *`. Tokens are bearer credentials, never cookies.
- The tileset metadata advertises tile matrix limits from the stored extent, but tiles outside them are served (empty), because the extent can be out of date when the table is edited outside kartaCMS.

## Mode 1: live from PostGIS

1. The tile engine builds one SQL query: tile envelope transformed into the table's coordinate system, zoom rules, the role's row filter.
   - The bounding-box filter runs in the table's own SRID, so its GiST index is used. For other SRIDs the envelope is densified before it is transformed; at zoom 0 there is no filter.
   - Geometries are clipped to the buffered tile in the source SRID before the transform to Web Mercator, so data reaching the poles does not break the transform.
2. PostGIS runs `ST_AsMVT` on the user table. The MVT layer name is the layer slug. An integer primary key becomes the feature id (and is not repeated as a property). Other key types are properties. json and jsonb columns are sent as JSON text. Timestamps are rendered in UTC.
3. The client gets the tile with an ETag that is a hash of the tile bytes. Edits made outside kartaCMS therefore never hide behind an old ETag (D-042).

Live is the only mode with row-level rules (D-043).

## Mode 2: live with a tile cache

1. The tile engine looks the tile up by layer, z/y/x and the layer's current revision. The revision is read from `karta.layers` in the same statement, so there is no stale-revision window.
2. **Hit**, and younger than the layer's maximum age: the cached tile goes straight back.
3. **Miss**, or older than the maximum age: PostGIS runs `ST_AsMVT`, the tile is stored in the cache, then returned.

The ETag is a hash of the tile bytes, stored with the tile.

The cache is an unlogged table in PostgreSQL. Exactly three things bump the layer revision, in the same transaction as the change: a re-ingest, a change to layer configuration that alters tile contents, and the refresh action (D-051). Old tiles stop being served at once.

The maximum age bounds how long an edit made outside kartaCMS can stay hidden when nobody presses refresh. The purge task only reclaims space. Cached layers have no row rules, so the key is layer + revision + z/y/x.

## Mode 3: published PMTiles or COG

Through `karta-app`:

1. The tile engine takes the layer's current build from the catalog cache.
2. It finds the tile's byte range in the PMTiles directory, which it holds in memory.
3. It does a range read of just that tile from object storage.
4. The client gets the tile with an ETag derived from the build.

After a publish, a replica may serve the previous build until its catalog cache is invalidated. Cleanup deletes a superseded build only after a grace period, 24 hours by default and never shorter than the catalog-cache TTL or the signed-URL lifetime (D-052).

Shortcut: the browser's `pmtiles://` or `cog://` protocol sends range requests straight to storage or a CDN, and `karta-app` is not involved. COG is always read this way.

- **Public files** are read directly.
- **Private files**: the style holds a stable `karta-app` address for the file, on `/pub`. On each request `karta-app` checks permission, creates a short-lived S3 pre-signed URL, and answers with a redirect to it. The style never holds a URL that goes stale, and the app handles no file bytes.

Requirements for signed URLs:

- Sign for the public storage hostname, not the internal one.
- The bucket's CORS rules must allow the `Range` request header and expose `Content-Range` and `ETag`.
- A signed URL grants the whole file, so a published layer has layer-level permission only. Switching a layer that has row rules to published removes the rules, after an explicit confirmation, and fails closed: each affected role loses access unless the admin grants it whole-layer read (D-043, D-055).

## Remote layer, with proxying switched on

The proxy is served on `/pub`.


1. The tile engine fills the secret into the URL template and rewrites headers, path or query string as configured.
2. The remote server answers.
3. The client gets the tile and never sees the secret.

With proxying off, which is the default, the browser reads the remote server directly and `karta-app` is not involved.

## Diagram

```mermaid
flowchart TD
  client["Map client"]
  entry["karta-app: auth and tile routes<br/>token checked by signature and expiry,<br/>layer config from the catalog cache"]
  client -->|"z/y/x + tile token, API key or nothing"| entry
  entry -->|"mode 1: live"| live["Tile engine builds one SQL query<br/>with the role's row filter"]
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
