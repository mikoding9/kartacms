# Site map

Every page of the site, and where its content comes from. "Product repository" is this repository, at the same commit as the site.

Three kinds of source:

- **New:** written for this site, with facts checked against the product repository.
- **Adapted:** an existing document rewritten for a user. The originals are written for contributors and coding agents, so they are never copied as they are.
- **Generated:** built from a file, not written by hand.

## Outside the documentation

| Page | Address | Source |
|---|---|---|
| Landing page | `/` | New. See `landing-page.md` |
| Not found | `/404` | New |
| Feedback | `/feedback/` | New. The form's script: `feedback/` |

## Documentation, under `/docs/`

### Start here

| Page | What the reader gets | Source |
|---|---|---|
| What is Karta | What it does, who it is for, what it does not do | New, from `README.md` and `docs/status.md` ("Out of scope for version 1") |
| Quick start | Karta running on their own machine, signed in, in a few steps | Adapted from `README.md` ("Development" and "Production-like check") |
| Your first map | Register a sample table, style it, put it on a map, share the link | New, following `docs/architecture/08-main-user-flow.md` |
| Concepts | Layers, styles, maps, basemaps; live, cached and published layers; roles and permissions | New, from `docs/architecture/01-overview.md` and `06-data-model.md` |

### Guides

One task per page, in five groups in the sidebar: Add data, Edit data, Make and share maps, People and access, Connect other software. Each page starts with what the reader needs and ends with how to check that it worked.

| Page | Source |
|---|---|
| Register a PostGIS table | `README.md`, `docs/status.md` (M1, M22a) |
| Upload a file (vector formats, CSV, KML) | `docs/status.md` (M2, M17) |
| Upload a raster | `docs/status.md` (M12) |
| Replace a layer's data | `docs/status.md` (M16) |
| Keep a layer up to date | `docs/status.md` (M31) |
| Make a layer from other layers | New (D-253) |
| Fields and rules | `docs/status.md` (M25, M32, M33) |
| Load data from a script | Adapted from `docs/automation.md` |
| Connect an AI agent | New (D-245); the clients' own documentation for their settings |
| Webhooks | Adapted from `docs/webhooks.md` |
| Write a custom tool | New (D-260), from `tools/README.md` and `packages/schemas/tools/README.md` |
| Style a layer (editor, icons, fonts) | `docs/status.md` (M3) |
| Build a map and choose a basemap | `docs/status.md` (M4) |
| Share a map (public, private, with roles, embed) | `docs/status.md` (M5, M22b) |
| Choose live, cached or published | `docs/architecture/04-tile-request-flow.md`, `docs/status.md` (M6, M7) |
| Add a remote layer and use the proxy | `docs/status.md` (M10) |
| People, teams, permissions and row rules | `docs/status.md` (M8, M28a, M28b) |
| API keys and tile tokens | `docs/status.md` (M5) |
| Edit features | `docs/status.md` (M20) |
| Export data | `docs/status.md` (M11) |
| The public catalogue | `docs/status.md` (M19) |
| Use Karta layers in MapLibre, QGIS and other clients | New. Test each client before writing about it |

### Deploy and operate

| Page | Source |
|---|---|
| Requirements | `docs/architecture/05-deployment.md`: PostgreSQL with PostGIS, S3-compatible storage, Hatchet |
| Deploy on one machine with Docker Compose | Adapted from `docs/architecture/05-deployment.md` ("Option A") |
| Settings reference (`KARTA_*` variables) | Generated or adapted from `.env.example` and `05-deployment.md`. Every variable, its default, and what it does |
| Email | `05-deployment.md` (D-120) |
| Single sign-on with OpenID Connect | `05-deployment.md` (D-137) |
| Backup, restore and upgrade | Adapted from `docs/operations.md` |
| Monitoring | Adapted from `docs/operations.md` ("Monitor") |
| Add a custom tool | New (D-260), from `05-deployment.md` and the README of karta-energy (D-268). The panel links to its address, `operate/custom-tools` |
| Known limitations | Adapted from `docs/status.md` ("Known limitations and open items") |

### Reference

| Page | Source |
|---|---|
| Admin API | Generated from `apps/karta-app/server/openapi/admin.json` |
| Public API | Generated from `apps/karta-app/server/openapi/pub.json` |
| OGC API (Tiles, Features, Styles) | The third OpenAPI document, served by a running instance (the smoke test mentions three). Find how it is produced before writing this page |
| Supported formats | `README.md`, `docs/status.md`: upload, export and raster formats in one table |

### Project

| Page | Source |
|---|---|
| Roadmap | Adapted from `docs/roadmap.md`: what is built, what comes after version 1, what is not planned |
| Changelog | By hand: a short summary per release, linking to `CHANGELOG.md` |
| Contributing | Short page linking to `CONTRIBUTING.md` and `CLA.md` in the product repository |
| Security | Short page linking to `SECURITY.md` |
| Architecture | Short overview, linking to `docs/architecture/` and the decision log in the product repository. Do not reproduce them |
| Licence and brand | AGPL-3.0 for the server, MIT for SDKs and schemas, CC BY 4.0 for this site's text and MIT for its code examples, the logo and names are not under any of them (`docs/brand/README.md`) |

## Open points for the owner

- How the API reference is rendered. A community Starlight plugin for OpenAPI documents may fit; check that it exists, is maintained and handles these files before proposing it.
- Which GIS clients to cover in "Use Karta layers in…".
