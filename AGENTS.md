# kartaCMS: instructions for coding agents

kartaCMS is an open-source geospatial CMS. Version 1 is about **publishing spatial data**: register or upload data, style it, arrange it into maps, and share those maps through standard APIs.

Read `docs/architecture/README.md` before making structural changes, and `docs/decisions/decision-log.md` before reversing anything that looks deliberate. The design was agreed before any code was written; these documents are the source of truth until the code says otherwise. `docs/status.md` says what kartaCMS does today and lists the known limitations, sorted into fix before 1.0, after 1.0 and stays so; update it when a milestone ends.

## Shape of the system

- **Two things we build**, in one monorepo:
  - `karta-app`: Hono backend that also serves the React + Vite admin SPA. Two packages, `server` and `web`, each with its own dev server, built into one image.
  - `karta-worker`: Python worker on a GDAL-based image, with tippecanoe, spreet and build_pbf_glyphs added.
- **Three hard dependencies**: PostgreSQL + PostGIS, an S3-compatible object store (RustFS is the default), and Hatchet (Hatchet Lite by default).

- **The public website** (D-184): `apps/site`, an Astro and Starlight site with the landing page and the user documentation. It is not part of the product or its images. Before working on it, read `apps/site/AGENTS.md`.

## Stack

- **Database access and migrations**: Drizzle and drizzle-kit (D-039). Tile SQL is hand-written and runs through Drizzle's raw SQL. What drizzle-kit cannot generate (the unlogged tile cache, roles and grants, extensions) goes in hand-written SQL files in the same migration sequence.
- **Auth**: better-auth with its Drizzle adapter, self-hosted (D-045), with optional sign-in through one provider from the environment: OpenID Connect, GitHub or plain OAuth 2.0 (D-137, D-194).
- **Object storage**: s3mini in `karta-app`, obstore in `karta-worker`, not the AWS SDKs (D-056). Each sits behind one small storage module, and nothing else imports the library directly. In the worker, GDAL reads datasets itself through `/vsis3/`, configured from the same storage settings.
- **Admin SPA**: React, Tailwind CSS, Base UI, react-icons, Zustand, SWR, wouter and MapLibre GL JS (D-041). Base UI is the library at base-ui.com, installed as `@base-ui/react`; it is **not** the npm package `baseui` (Uber's Base Web). The SPA root element has `isolation: isolate`, as Base UI requires for its popups.
  - **Prefer Base UI** (D-140): where Base UI has a component (select, combobox, checkbox, radio, switch, slider, number field, toggle, tooltip, dialog, alert dialog, toast, collapsible, fieldset, field, input, button…), use it, through the wrappers in `web/src/ui/`, rather than a native element or a hand-built one. Not covered: native `<form>` (Base UI Form blocks resubmitting while a field shows a server error), file inputs, the colour picker, and the embeddable map viewer, which stays native to keep it light.

## Tooling

- **TypeScript**: pnpm workspaces, Node 26 LTS. `.node-version` pins the exact version (fnm and CI read it).
  - `.pnpmfile.cjs` removes better-auth's optional peers on drizzle-kit, vitest and react, so they stay out of the server's production dependencies. If kartaCMS ever uses one of those better-auth features, take it out of that list.
- **Python**: uv, with a virtual workspace root. Python 3.14, the Python of the GDAL base image.
- **Lint and format**: Biome for TypeScript, JSON and CSS (not Markdown); ruff for Python. Tests: Vitest and pytest.
- **Commands** (from the repository root):
  - `pnpm install` and `uv sync`: install everything.
  - `pnpm dev`: the Hono and Vite dev servers on the host.
  - `pnpm lint`, `pnpm typecheck`, `pnpm test`, `pnpm build`. `pnpm build` leaves the website out; `pnpm site:dev` and `pnpm site:build` run it.
  - `uv run ruff check .`, `uv run ruff format --check .`, `uv run pytest`.
  - `pnpm --filter @karta/server db:generate`: create a migration after changing `src/db/schema.ts`; add `--custom --name=<name>` for a hand-written one (grants and anything drizzle-kit cannot express). See `apps/karta-app/server/migrations/README.md`.
  - `pnpm --filter @karta/server db:migrate`: apply migrations and the seed without starting the server (`karta-app` also does this at start).
  - `.env` holds what the containers see; the dev servers, tests and `db:migrate` on the host read `.env`, then `.env.dev` (the addresses as the host sees them, D-144). A shell command that needs the host's view sources both: `(set -a; . ./.env; . ./.env.dev; set +a; …)`.
  - Server integration tests run against PostgreSQL when `KARTA_TEST_ADMIN_DATABASE_URL` is set (it is in `.env.dev.example`); otherwise they are skipped.
  - The storage smoke test (D-056) runs on both sides against RustFS when `KARTA_TEST_STORAGE=true`, with the storage settings from `.env` and `.env.dev`: `pnpm --filter @karta/server exec vitest run src/storage` and `uv run pytest apps/karta-worker/tests -k storage`. With the limited keys of D-221, `KARTA_TEST_STORAGE_LIMITED=true` also checks that each is refused what it should be.
  - The worker's ingest tests need GDAL, so they run inside the dev worker container, with the Compose dependencies up: `(set -a; . ./.env; set +a; docker compose exec -T -e KARTA_TEST_INGEST=true -e KARTA_TEST_STORAGE=true -e KARTA_STORAGE_ACCESS_KEY="${KARTA_STORAGE_ADMIN_ACCESS_KEY:-$KARTA_STORAGE_ACCESS_KEY}" -e KARTA_STORAGE_SECRET_KEY="${KARTA_STORAGE_ADMIN_SECRET_KEY:-$KARTA_STORAGE_SECRET_KEY}" -e KARTA_TEST_STORAGE_PUBLIC_VIA=http://rustfs:9000 -e KARTA_TEST_ADMIN_DATABASE_URL="postgresql://postgres:${KARTA_POSTGRES_SUPERUSER_PASSWORD}@postgres:5432/karta" karta-worker-dev pytest -p no:cacheprovider apps/karta-worker/tests)`. They also store what karta-app stores, so they take the admin key (D-221). CI runs the same (`worker-ingest`).
  - `pnpm test:browsers`: the journeys in Chromium, Firefox and WebKit (D-216), against the throwaway stack of `scripts/browser-tests-stack.sh up`. See `apps/karta-app/browser-tests/README.md`.
  - `python3 -I scripts/build-sample-data.py`: build the sample data again (D-219); see `apps/karta-app/server/sample/README.md`.
  - `scripts/upgrade-test/run.sh`: upgrade a database as 0.6.0 left it to this checkout and ask the API for all that was in it (M46), in a throwaway PostgreSQL container; CI runs the same (`upgrade`). Run it after adding a migration. `scripts/upgrade-test/make-fixture.sh` makes the fixture again, from the tag `v0.6.0`.
  - `scripts/smoke/two-instances.sh`: check two instances on one throwaway PostgreSQL server (D-209); run it after changing `deploy/postgres/setup.sql`, `scripts/db-setup.sh` or grants.
  - `scripts/smoke/storage-keys.sh`: check what each storage key may and may not do on a throwaway RustFS and Caddy (D-221); run it after changing `deploy/storage/`, `deploy/rustfs/init.sh`, `deploy/caddy/storage-on.caddy`, or which files a side reads or writes.
  - `node --test scripts/fill-secrets.test.mjs`: the script that fills in `.env` (D-223). The examples in `.env.example` start with `change-me`; `karta-app` refuses that prefix on a public address, so give a new secret there such a value.
  - `pnpm size`: after `pnpm build`, what a visitor's browser downloads to show a map at `/m/<slug>`, in bytes as sent (Brotli or gzip): the first load, what comes on demand, and the panel's first load for information. CI warns, and never fails, when the viewer's first load is more than 5% over `apps/karta-app/web/page-size.json`. If the growth is meant, `pnpm size --update` writes the new baseline; commit it. `node --test scripts/page-size.test.mjs` tests the script.
  - `scripts/build-glyphs.sh`: build the bundled fonts' glyphs once for the dev server (D-064), into the gitignored `apps/karta-app/server/glyphs`. It uses the worker's dev image; the `karta-app` image builds its own.
  - `pnpm openapi`: rewrite the committed OpenAPI documents (`apps/karta-app/server/openapi/`) after changing an `/api` or `/pub` route (D-109). A new route needs its description in its route file's `…Docs` list; the coverage test fails without it.
    Each route says its `stability` (D-220): `stable` is promised in `docs/api-stability.md`, `internal` serves the panel only. A guide may name stable operations only.
  - `pnpm api:guard`: what CI checks of that promise, in a second and without an install or a database. It compares the committed documents with those of the last release tag (`git fetch --tags`) and prints each break. Undo it, or name it in `apps/karta-app/server/openapi/breaking.md` with its decision. Empty that list after a release.
  - `pnpm codegen`: regenerate TypeScript and Python types from `packages/schemas/jobs`. Never edit files under `generated/` by hand; CI fails if they differ from what codegen produces.
  - `scripts/vulnerability-scan.py --lockfiles --image <local image>`: look for known vulnerabilities as CI does (D-222); it needs Docker. Exceptions, each with a reason and an end date, are in `.github/vulnerability-exceptions.toml`.
- **Compose** (D-144, D-147): one block per part in `deploy/compose/` (postgres, storage, hatchet, worker, app, background, caddy, dev), combined into presets in `deploy/`: `compose.dev.yaml` (development: the dependencies and the worker with its source mounted), `compose.yaml` (everything behind Caddy, one machine), `compose.full.yaml`, `compose.utils.yaml`, `compose.hatchet.yaml`, `compose.storage.yaml`, `compose.worker.yaml`, `compose.app.yaml`, `compose.background.yaml`. `COMPOSE_FILE` in `.env` chooses them (`COMPOSE_FILE=deploy/compose.dev.yaml`); there are no profiles. Combine presets, never blocks. Blocks take every connection from the environment, default to the bundled service, and never `depends_on` another block. karta-app and karta-worker are pulled from GHCR (`KARTA_VERSION`); `docker compose -f deploy/compose.build.yaml build` builds them as `kartacms/*:local`, for `KARTA_APP_IMAGE` and `KARTA_WORKER_IMAGE`. `scripts/deploy-bundle.sh` makes the release's deploy bundle; a file a block mounts must be in its list. **Never run the dev worker beside another worker on the same Hatchet.**
- **Graphify**: the project uses a Graphify knowledge graph of this repository to help coding agents. When one is present, query it for structure and relationships before searching files, and rebuild it after structural changes.

## Rules that must hold

1. **Never alter the structure of the user's tables.** kartaCMS registers existing PostGIS tables. It changes their rows only in a layer that an admin has unlocked, with the database owner's grant, and only by `UPDATE`: it never adds or deletes any (D-192). Its own data lives in the `karta` schema, and datasets loaded from uploads live in the `karta_data` schema (D-048). Do not add columns, indexes or triggers to user tables, and never grant kartaCMS access to them: the database owner does that.
2. **No extra database round trip per tile request for auth or catalog data** (D-044).
   - Tokens are verified by signature and expiry only.
   - Layer configuration, permissions, row filters, map membership and visibility come from an in-memory catalog cache. It is invalidated by LISTEN/NOTIFY, with a TTL of about 60 s as a safety net.
   - Where correctness depends on the layer revision, resolve it in the same SQL statement that reads the tile.
   - API keys on the tile path are resolved through a cache of key hash → grants.
   - Admin sessions never go on the tile path.
3. **Permissions become SQL filters.** Row rules are compiled into the query in the data service and tile engine, not checked row by row in middleware. Row rules exist in live mode only (rule 12).
4. **Every cache key includes the layer revision.** Exactly four things bump `layers.revision`, in the same transaction as the change: a re-ingest, a change to layer configuration that alters tile contents, the refresh action (D-051), and a saved feature edit (D-126). Purging only reclaims space; it is never needed for correctness. Edits made outside kartaCMS must still reach clients (D-042):
   - Live and cached ETags are a hash of the tile bytes, never the revision.
   - Cached tiles are rebuilt once they are older than the layer's maximum age.
5. **Storage is endpoint + bucket + prefix + credentials, all from the environment.** Every object key is relative to the prefix. Never assume the bucket root, and never manage bucket-level settings (CORS, lifecycle) from the app.
6. **Use only the small S3 feature set**: range GET, multipart upload, pre-signed URLs, CORS, ETags. Do not depend on bucket policies, versioning, lifecycle rules or event notifications.
7. **Build artefacts get a new, never-reused storage key.** Publishing swaps a pointer in Postgres (`layers.current_build_id`); it never overwrites a file. A superseded build is deleted only after a grace period: 24 hours by default, never shorter than the catalog-cache TTL or the signed-URL lifetime (D-052).
8. **kartaCMS owns the job record.** The `jobs` table is the source of truth for status, progress and results. Hatchet runs the work.
9. **Job payloads are defined once as JSON Schema**, and both the TypeScript and Python types are generated from it. Data both sides need, such as the starting styles, lives as JSON files in the same schemas package; neither side generates it in code.
10. **All configuration comes from the environment.** Two settings drive URLs: the public app URL and the public storage URL. Never assume HTTPS, a single database, or a fixed hostname.
11. **Routes: three prefixes, then the SPA fallback mounted last on `/*`** (D-053).
    - `/api`: the admin API and the tile-token exchange, with session auth.
    - `/ogc`: only what the OGC standards define: Tiles, Features, TileJSON beside them, and styles shaped like the OGC API Styles draft.
    - `/pub`: kartaCMS's own public delivery endpoints: assembled map styles, sprites, glyphs, the signed-URL redirect and the remote-layer proxy.
    - `KARTA_SERVER_ROLE` is `all` (the default) or a list of roles: `tiles` serves `/ogc` and `/pub`; `api` serves `/api` and the SPA; `background` does the scheduled and long work as a Hatchet worker and answers only `/api/health` and `/api/metrics` (D-185). Nothing that takes long runs in a replica without `background`.
    - Outside the prefixes, only the SPA's pages and two root files for search engines, `/robots.txt` and `/sitemap.xml`, served with the SPA (D-124).
12. **Row-level rules apply in live mode only** (D-043). Cached and published layers have layer-level permission only, because a cached tile is shared and a signed URL grants the whole file.
    - Switching a layer that has row rules to cached or published removes the rules, and it **fails closed**: each affected team loses access to the layer unless the admin explicitly grants it whole-layer read in the same step (D-055). Only admins can do it, and the API refuses unless the request explicitly allows dropping the rules.
    - Switching back to live does not restore them.
    - A row rule cannot be added while a layer is cached or published.
13. **The proxy for remote layers must refuse internal and private addresses**, limit redirects, and enforce timeouts and size limits. Only the operator can allow named internal hosts, through `KARTA_PROXY_ALLOW_PRIVATE`; cloud metadata addresses stay refused (D-094). The proxy builds every upstream request itself from the tile coordinates (D-092). Secrets are stored encrypted and never returned by the API. Only admins can create or edit a proxied remote layer.
14. **kartaCMS never needs superuser at runtime** (D-047).
    - It connects as separate non-superuser roles where the deployment provides them: `karta_owner` for migrations, `karta_app`, `karta_worker`. Where several instances share a server, `karta_app` and `karta_worker` are groups without a login, and CONNECT is never granted to them (D-209).
    - Only the worker may create tables, and only in `karta_data`. `karta_app` may insert, update and delete rows in them, for feature editing, and never changes their structure (D-127). It also writes the catalog rows for what it produces (layers, starting styles, uploads, builds), in the same transaction that completes the job (D-049), with the permissions of the team an upload belongs to, for layers it creates only (D-169).
    - `statement_timeout` is set per connection from configuration, never with `ALTER ROLE`. Grants to the named roles run only if the role exists (D-050).
    - Table, schema and column names from introspection are always quoted as identifiers, never interpolated into SQL as text.

## Out of scope for version 1

Adding or deleting rows in registered user tables (existing ones can be changed where the owner and an admin allow it, D-192), serving WMS or WMTS, server-rendered map images, tiles in grids other than Web Mercator, multi-tenancy, a Helm chart, SLD import and export. Sign-in with one provider is in (D-137, D-194); several at once and a settings UI for them are not.

## Licence

Server code is AGPL-3.0. Client SDKs, the JSON Schemas and the types generated from them are MIT. The website's text is CC BY 4.0, its code examples MIT (`apps/site/LICENSE.md`). Outside contributors sign a CLA (licence grant).
