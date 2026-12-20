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

The official OGC API – Tiles conformance suite runs in CI. To run it locally against a running `karta-app` with a public layer (the suite container reaches the host as `host.docker.internal`, so start `karta-app` with `KARTA_PUBLIC_APP_URL=http://host.docker.internal:<port>`):

```sh
OGC_TILE_URL_TEMPLATE="http://host.docker.internal:<port>/ogc/collections/<slug>/tiles/WebMercatorQuad/{tileMatrix}/{tileRow}/{tileCol}" \
  scripts/ogc-conformance.sh http://host.docker.internal:<port>/ogc /tmp/ogc-results
```

The Compose profiles are described in [`docs/architecture/05-deployment.md`](docs/architecture/05-deployment.md).

## Licence

Copyright (c) 2026 Jatmiko Herjati and kartaCMS contributors.

The server is licensed under AGPL-3.0 (see `LICENSE`). Client SDKs, the JSON Schemas and the types generated from them are MIT (see `packages/schemas/LICENSE`). The core will stay under an OSI-approved licence.
