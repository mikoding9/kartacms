# Roadmap

## Milestone 1: one thin slice through every layer of the system

Prove introspection, the tile path, auth and the development setup before adding breadth.

1. Monorepo scaffold, CI, and the Compose file with its `dev` and `prod` profiles (D-040). Images run on arm64 (Apple Silicon) and amd64.
2. Database roles and the `karta` schema through Drizzle migrations (D-039, D-047). `karta-app` checks for PostGIS at start.
3. Login with better-auth, and the first admin created from env variables (D-045).
4. `karta-app` registers one existing PostGIS table as a layer (private, live, with its starting style).
5. Live tiles for that layer through the OGC Tiles endpoint, with tile tokens and the catalog cache (D-044). The OGC API Tiles conformance suite runs in CI.
6. The admin panel shows that layer over the default basemap, OpenFreeMap Liberty (D-046).
7. The storage smoke test against RustFS, for both s3mini (`karta-app`) and obstore (`karta-worker`): range GET, multipart upload, and pre-signed GET and PUT URLs signed for the public storage URL (D-056). Also bucket CORS, and the `Range` header kept across a redirect. If either library fails, stop and decide before switching.

## Milestone 2: uploads and the worker

Signed uploads, the job record, Hatchet, and the vector ingest task into `karta_data` (D-048), so a file becomes a layer.

## Then, in rough order

- Styles and the style editor; sprites and glyphs.
- Maps, basemaps and the map editor.
- Sharing, API keys (including on the tile path) and the public viewer.
- The cached mode with its maximum age, and the purge task.
- Published mode: PMTiles builds, COG, signed URLs, cleanup with its grace period (D-052). Dropping row rules on the switch to cached or published, failing closed (D-043, D-055).
- Remote layers and the optional proxy.
- Exports.
- OGC API Features, with its conformance suite in CI.

## After version 1

- Geometry editing in the browser, and writing to user tables (granted per table by the database owner).
- OAuth/OIDC login.
- SLD import and export.
- Uploaded fonts together with vector basemaps (a glyph endpoint that falls back to the basemap provider).
- A Helm chart.

## Far future, not planned

- Serving WMS and WMTS. Both need a server-side renderer, which would be an optional extra container. Until then, clients that need WMS can run GeoServer or QGIS Server on the same database.
