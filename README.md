# kartaCMS

An open-source geospatial CMS. Register or upload spatial data, style it, arrange it into maps, and share those maps through OGC API Tiles, OGC API Features and MapLibre-compatible endpoints.

Status: design agreed; Milestone 1 in progress.

- Architecture: [`docs/architecture/`](docs/architecture/README.md)
- Decisions and their reasons: [`docs/decisions/decision-log.md`](docs/decisions/decision-log.md)
- First milestone and what comes after: [`docs/roadmap.md`](docs/roadmap.md)
- Instructions for coding agents: [`AGENTS.md`](AGENTS.md)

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
