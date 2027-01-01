<h1>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/brand/svg/kartacms-logo-on-dark.svg">
    <img src="docs/brand/svg/kartacms-logo.svg" alt="kartaCMS" height="72">
  </picture>
</h1>

[![CI](https://github.com/mikoding9/kartacms/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/mikoding9/kartacms/actions/workflows/ci.yml) [![Latest release](https://img.shields.io/github/v/release/mikoding9/kartacms?color=3f4a2a)](https://github.com/mikoding9/kartacms/releases/latest) [![Licence: AGPL-3.0](https://img.shields.io/badge/licence-AGPL--3.0-3f4a2a)](LICENSE)

**An open-source geospatial CMS.** Register PostGIS tables or upload files, style them in the browser, arrange them into maps, and share those maps through open standards: OGC API – Tiles, OGC API – Features, and MapLibre styles.

[Website](https://kartacms.com) · [Documentation](https://kartacms.com/docs/) · [Demo](https://demo.kartacms.com/login) · [Roadmap](docs/roadmap.md) · [Changelog](CHANGELOG.md)

![The style editor: two drawings of the layer Cities on the left, and a live map of Europe with them on the right.](apps/site/src/assets/screens/screen-landing.webp)

**Status:** version 0.17.0. The version 1 scope is built (see the [roadmap](docs/roadmap.md)); known limitations are in [`docs/status.md`](docs/status.md). The API is not stable before 1.0.0.

## Try it

- **In your browser:** sign in to the [demo](https://demo.kartacms.com/login) with GitHub. You can upload data and make maps for about 3 days; then your account is deleted.
- **On your own computer:** follow the [quick start](https://kartacms.com/docs/quick-start/). You need only Docker with Compose, not this repository.
- **On a server:** see [Deployment](#deployment).

To work on the code, see [Development](#development).

## What it does

- **Data in.** Register existing PostGIS tables without changing them, or upload GeoPackage, GeoJSON, FlatGeobuf, a zipped Shapefile, a CSV with coordinates, or KML/KMZ, in parts, straight to object storage. Rasters too (GeoTIFF, JPEG 2000, ERDAS Imagine, ASCII Grid): imagery, elevation and other data rasters become Cloud Optimized GeoTIFFs and tiles.
- **Layers, served three ways.** *Live* vector tiles from PostGIS, *cached* tiles that rebuild when the data changes, or *published* PMTiles files served from object storage. Remote layers (XYZ, WMS, vector tiles and TileJSON, PMTiles) can be added as they are or through a guarded proxy.
- **Styling in the browser.** MapLibre styles with an editor, icon sets and fonts, colour relief and hillshade for data rasters.
- **Maps, each with a page of its own.** Layers over a basemap, with panels, texts, pictures, colours and popups designed in a full-screen editor with a live preview. Public or private, and ready to embed.
- **Feature editing** for uploaded data: change attributes, add, delete and draw features on the map, with write permission per team, conflict checks and an edit history.
- **A public catalogue** at `/explore`, when an admin turns it on: search public maps and layers by title, description and keywords, with thumbnails, a preview page per layer, and tags for search engines and link previews.
- **Access control.** Four fixed roles (Admin, Publisher, Editor, Viewer) and any number of teams, layer permissions per team, and row rules that become SQL filters. API keys for scripts and sites, exchanged for short-lived tile tokens. Publishers upload into their teams and manage those teams' layers without being admins.
- **Standard delivery.** OGC API – Tiles and Features (checked against the official OGC test suites), TileJSON, MapLibre styles, sprites and glyphs.
- **Exports** to GeoPackage, GeoJSON, CSV, Shapefile, FlatGeobuf and KML, with filters; rasters as COG.
- **An API reference** in the panel at `/docs/api`, generated from the code.

It runs as two containers of its own, `karta-app` (Hono server and the React admin panel) and `karta-worker` (Python with GDAL and the tile tools), on PostgreSQL + PostGIS, any S3-compatible object store (RustFS by default) and Hatchet.

## Documentation

- Architecture: [`docs/architecture/`](docs/architecture/README.md)
- Deployment: [`docs/architecture/05-deployment.md`](docs/architecture/05-deployment.md)
- Backup, restore and upgrade: [`docs/operations.md`](docs/operations.md)
- How much memory it needs, measured: [`docs/benchmarks.md`](docs/benchmarks.md)
- How fast it is, measured against goals: [`docs/speed.md`](docs/speed.md)
- Load and update data from a script: [`docs/automation.md`](docs/automation.md)
- Tell other systems what changed: [`docs/webhooks.md`](docs/webhooks.md)
- Decisions and their reasons: [`docs/decisions/decision-log.md`](docs/decisions/decision-log.md)
- Roadmap: [`docs/roadmap.md`](docs/roadmap.md)
- Status and known limitations: [`docs/status.md`](docs/status.md)
- Changes per release: [`CHANGELOG.md`](CHANGELOG.md)
- The API: `/docs/api` on a running instance, or the OpenAPI documents in [`apps/karta-app/server/openapi/`](apps/karta-app/server/openapi/)
- The public website and user documentation (Astro, live at <https://kartacms.com>): [`apps/site/`](apps/site/README.md)
- Instructions for coding agents: [`AGENTS.md`](AGENTS.md)

## Contributing and security

Contributions are welcome. Read [`CONTRIBUTING.md`](CONTRIBUTING.md); contributors sign the [CLA](CLA.md) once, on their first pull request. Everyone who takes part follows the [Code of Conduct](CODE_OF_CONDUCT.md). Report security problems privately, as [`SECURITY.md`](SECURITY.md) describes.

## Development

You need Docker, Node 26 (the version in `.node-version`; fnm picks it up) with pnpm, and uv 0.14 or later. Everything else (PostgreSQL + PostGIS, RustFS, Hatchet Lite, GDAL and the tile tools) runs in containers.

```sh
cp .env.example .env              # its passwords are fine on localhost, and only there
cp .env.dev.example .env.dev      # the same passwords: addresses as the host sees them
docker compose up -d              # deploy/compose.dev.yaml: dependencies, the dev worker, sample data
deploy/hatchet/create-token.sh    # once: writes HATCHET_CLIENT_TOKEN to .env
docker compose up -d              # restarts the worker with its token
pnpm install && uv sync
pnpm dev                          # karta-app dev servers on the host
```

An installation from a release's files has the same Compose project name, `kartacms`. Don't start one on this machine without `COMPOSE_PROJECT_NAME=karta-try` in its `.env`: it would share the containers and volumes of your development stack, and `docker compose down --volumes` would delete them.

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

`deploy/compose.yaml` runs the images behind Caddy, as on one production machine. On your own machine, build the images from your checkout, switch the `.env` settings below, then check the stack with the smoke test (CI does the same):

```sh
docker compose stop karta-worker-dev   # never run the dev worker beside another worker
docker compose -f deploy/compose.build.yaml build
# in .env: COMPOSE_FILE=deploy/compose.yaml, KARTA_PUBLIC_BIND_ADDRESS=127.0.0.1,
# KARTA_APP_IMAGE=kartacms/karta-app:local, KARTA_WORKER_IMAGE=kartacms/karta-worker:local,
# KARTA_PUBLIC_APP_URL=http://app.localhost, KARTA_PUBLIC_STORAGE_URL=http://storage.localhost,
# KARTA_STORAGE_CORS_ORIGINS=http://app.localhost
docker compose up -d --wait
(set -a; . ./.env; set +a; scripts/prod-smoke.sh http://app.localhost http://storage.localhost)
```

The admin panel is then at http://app.localhost.

## Deployment

Each [release](https://github.com/mikoding9/kartacms/releases) publishes the `karta-app` and `karta-worker` images to GHCR and attaches a deploy bundle, `kartacms-deploy-X.Y.Z.tar.gz`: the Compose files, the files they mount, the backup scripts and an `.env.example` set to that version. Running Karta needs only Docker and the bundle, not this repository.

The Compose presets in `deploy/` cover the common shapes: `deploy/compose.yaml` runs everything on one machine behind Caddy; `deploy/compose.external-s3.yaml` is the same with a provider's S3; `deploy/compose.full.yaml` runs Karta against PostgreSQL, S3 and Hatchet from a provider or other machines; `compose.utils.yaml`, `compose.hatchet.yaml`, `compose.storage.yaml`, `compose.worker.yaml`, `compose.app.yaml` and `compose.background.yaml` run the parts on their own. Combine them with `COMPOSE_FILE` in `.env`. [`docs/architecture/05-deployment.md`](docs/architecture/05-deployment.md) describes the presets, the settings and the split setups, and [`docs/operations.md`](docs/operations.md) backup, restore and upgrade.

## Licence

Copyright (c) 2026 Jatmiko Herjati and kartaCMS contributors.

The server is licensed under AGPL-3.0 (see `LICENSE`). Client SDKs, the JSON Schemas and the types generated from them are MIT (see `packages/schemas/LICENSE`), and so are the custom tools in `tools/` (see `tools/LICENSE`). The text of the website in `apps/site` is CC BY 4.0, and the code examples in it are MIT (see `apps/site/LICENSE.md`). The core will stay under an OSI-approved licence.
