# kartaCMS

An open-source geospatial CMS for **publishing spatial data**. Register PostGIS tables or upload files, style them in the browser, arrange them into maps, and share those maps through standard APIs: OGC API – Tiles, OGC API – Features, and MapLibre styles.

**Status:** version 0.1.0. The version 1 scope is built (see the [roadmap](docs/roadmap.md)); known limitations are in [`docs/status.md`](docs/status.md). The API is not stable before 1.0.0.

## What it does

- **Data in.** Register existing PostGIS tables without changing them, or upload GeoPackage, GeoJSON, FlatGeobuf, a zipped Shapefile, a CSV with coordinates, or KML/KMZ, in parts, straight to object storage. Rasters too (GeoTIFF, JPEG 2000, ERDAS Imagine, ASCII Grid): imagery, elevation and other data rasters become Cloud Optimized GeoTIFFs and tiles.
- **Layers, served three ways.** *Live* vector tiles from PostGIS, *cached* tiles that rebuild when the data changes, or *published* PMTiles files served from object storage. Remote layers (XYZ, WMS, vector tiles and TileJSON, PMTiles) can be added as they are or through a guarded proxy.
- **Styling in the browser.** MapLibre styles with an editor, icon sets and fonts, colour relief and hillshade for data rasters.
- **Maps.** Layers in order over a basemap, with a shareable viewer, public or private.
- **Feature editing** for uploaded data: change attributes, add, delete and draw features on the map, with per-role write permission, conflict checks and an edit history.
- **A public catalogue** at `/explore`, when an admin turns it on: search public maps and layers by title, description and keywords, with thumbnails, a preview page per layer, and tags for search engines and link previews.
- **Access control.** Users and roles, layer permissions, and row rules that become SQL filters. API keys for scripts and sites, exchanged for short-lived tile tokens.
- **Standard delivery.** OGC API – Tiles and Features (checked against the official OGC test suites), TileJSON, MapLibre styles, sprites and glyphs.
- **Exports** to GeoPackage, GeoJSON, CSV, Shapefile, FlatGeobuf and KML, with filters; rasters as COG.
- **An API reference** in the panel at `/docs/api`, generated from the code.

It runs as two containers of its own, `karta-app` (Hono server and the React admin panel) and `karta-worker` (Python with GDAL and the tile tools), on PostgreSQL + PostGIS, any S3-compatible object store (RustFS by default) and Hatchet.

## Documentation

- Architecture: [`docs/architecture/`](docs/architecture/README.md)
- Deployment: [`docs/architecture/05-deployment.md`](docs/architecture/05-deployment.md)
- Backup, restore and upgrade: [`docs/operations.md`](docs/operations.md)
- Decisions and their reasons: [`docs/decisions/decision-log.md`](docs/decisions/decision-log.md)
- Roadmap: [`docs/roadmap.md`](docs/roadmap.md)
- Status and known limitations: [`docs/status.md`](docs/status.md)
- Changes per release: [`CHANGELOG.md`](CHANGELOG.md)
- The API: `/docs/api` on a running instance, or the OpenAPI documents in [`apps/karta-app/server/openapi/`](apps/karta-app/server/openapi/)
- Instructions for coding agents: [`AGENTS.md`](AGENTS.md)

## Contributing and security

Contributions are welcome. Read [`CONTRIBUTING.md`](CONTRIBUTING.md); contributors sign the [CLA](CLA.md) once, on their first pull request. Report security problems privately, as [`SECURITY.md`](SECURITY.md) describes.

## Development

You need Docker, Node 26 (the version in `.node-version`; fnm picks it up) with pnpm, and uv 0.14 or later. Everything else (PostgreSQL + PostGIS, RustFS, Hatchet Lite, GDAL and the tile tools) runs in containers.

```sh
cp .env.example .env              # then change the passwords
docker compose up -d              # dependencies, the dev worker, sample data
deploy/hatchet/create-token.sh    # once: writes HATCHET_CLIENT_TOKEN to .env
docker compose up -d              # restarts the worker with its token
pnpm install && uv sync
pnpm dev                          # karta-app dev servers on the host
```

| Service | Address |
|---|---|
| Admin SPA (Vite) | http://localhost:5173 |
| PostgreSQL | 127.0.0.1:5432, database `karta` |
| RustFS (S3 API / console) | http://localhost:9000 / http://localhost:9001 |
| Hatchet dashboard | http://localhost:8888 |

The official OGC API – Tiles and OGC API – Features conformance suites run in CI, on the tables in `scripts/ogc-conformance-fixture.sql` registered as public layers. To run them locally against a running `karta-app` (the suite container reaches the host as `host.docker.internal`, so start `karta-app` with `KARTA_HOST=0.0.0.0` and `KARTA_PUBLIC_APP_URL=http://host.docker.internal:<port>`), preferably on a database of its own:

```sh
OGC_TILE_URL_TEMPLATE="http://host.docker.internal:<port>/ogc/collections/<slug>/tiles/WebMercatorQuad/{tileMatrix}/{tileRow}/{tileCol}" \
  scripts/ogc-conformance.sh http://host.docker.internal:<port>/ogc /tmp/ogc-results/tiles
OGC_ETS_SUITE=features scripts/ogc-conformance.sh http://host.docker.internal:<port>/ogc /tmp/ogc-results/features
```

The Features suite tests every public collection that has items, so each must hold features.

### Production-like check

The `prod` profile runs the built images behind Caddy. On your own machine, switch the `.env` settings below, then check the stack with the smoke test (CI does the same):

```sh
# in .env: COMPOSE_PROFILES=prod, KARTA_PUBLIC_BIND_ADDRESS=127.0.0.1,
# KARTA_PUBLIC_APP_URL=http://app.localhost, KARTA_PUBLIC_STORAGE_URL=http://storage.localhost,
# KARTA_STORAGE_CORS_ORIGINS=http://app.localhost
docker compose stop karta-worker-dev   # never run the dev and prod workers together
docker compose up -d --build --wait
(set -a; . ./.env; set +a; scripts/prod-smoke.sh http://app.localhost http://storage.localhost)
```

The admin panel is then at http://app.localhost. The Compose profiles and production settings are described in [`docs/architecture/05-deployment.md`](docs/architecture/05-deployment.md).

## Licence

Copyright (c) 2026 Jatmiko Herjati and kartaCMS contributors.

The server is licensed under AGPL-3.0 (see `LICENSE`). Client SDKs, the JSON Schemas and the types generated from them are MIT (see `packages/schemas/LICENSE`). The core will stay under an OSI-approved licence.
