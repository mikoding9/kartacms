# Deployment

## What version 1 ships

One Compose file with two profiles, `dev` and `prod` (D-035, D-040). No Helm chart.

## The Compose file

| Profile | Services | Published ports |
|---|---|---|
| None (always start) | PostgreSQL + PostGIS, RustFS, Hatchet Lite | Bound to an address taken from an env variable, `127.0.0.1` by default |
| `dev` | `karta-worker-dev`: built from the worker's dev target, source mounted, reloads on change | None |
| `prod` | `karta-app` and `karta-worker` from built images, Caddy | Only Caddy publishes 80 and 443 publicly |

- `karta-worker-dev` and `karta-worker` share their common configuration through a YAML anchor or `extends`, so they cannot drift.
- **Never start both profiles together**: two workers would pull from the same queue with different code.
- Localhost-only ports are harmless in production on a single machine, so each dependency has one definition.
- A PostgreSQL init script creates the database roles, the two databases and the PostGIS extension (see below).
- The PostgreSQL image is built in `deploy/postgres` from the official multi-arch `postgres` image plus the PostGIS package from the PostgreSQL apt repository, because `postgis/postgis` publishes amd64 images only.
- One-shot services: `rustfs-init` creates the bucket and sets its CORS rules (deployment-side, rule 5); in `dev`, `sample-data` loads Natural Earth tables into a `sample` schema and grants kartaCMS's roles read access, as a database owner would.
- Hatchet Lite generates its own keys on first start. The worker's API token is created once with `deploy/hatchet/create-token.sh`, which writes it to `.env`.

## Option A: one machine, Docker Compose (production)

The `prod` profile. Six containers:

| Container | Notes |
|---|---|
| Caddy | TLS with automatic certificates. Two hostnames: one for the app, one for storage. The only ports published beyond localhost (80, 443). |
| `karta-app` | SPA, API and tiles in one process |
| `karta-worker` | Built image |
| Hatchet Lite | |
| PostgreSQL + PostGIS | Two databases: `karta` (schemas `karta` and `karta_data`) and `hatchet`, each with its own roles. Volume. |
| RustFS | Volume. Reached by browsers through Caddy. |

Browsers must reach object storage as well as `karta-app`, because public files and signed URLs are read straight from storage.

### Settings and behaviour

- **Caddy's two site addresses are the two public URLs** (`deploy/caddy/Caddyfile`), so they are set once. Each must be `scheme://host`, with no path and no trailing slash: Caddy reads a path as a matcher, and every other path would then fail. Use the default ports, because only 80 and 443 are published.
  - An `https://` URL gets a certificate automatically. That needs public DNS for both hostnames and ports 80 and 443 reachable. `KARTA_ACME_EMAIL` is optional.
  - An `http://` URL is served as plain HTTP: the production-like check uses `http://app.localhost` and `http://storage.localhost`, which browsers and curl resolve to the loopback address.
- Caddy publishes on `KARTA_PUBLIC_BIND_ADDRESS` (`0.0.0.0` by default; `127.0.0.1` for the local check). PostgreSQL, RustFS and Hatchet still publish only on `KARTA_BIND_ADDRESS`, `127.0.0.1` by default.
- `KARTA_STORAGE_CORS_ORIGINS` must include the public app URL: `rustfs-init` sets the bucket's CORS rules from it.
- **App site**: text responses, JSON and vector tiles are compressed. Caddy marks the ETag of a compressed response and removes the mark from `If-None-Match` before passing it on, so tile revalidation still ends in 304. Responses carry `X-Content-Type-Options: nosniff` and a referrer policy, and no `Server` header. There is no Content Security Policy yet: MapLibre needs workers and `blob:` URLs, which a policy must allow explicitly.
- **Storage site**: no compression (it would break range requests and object ETags), no body size limit and no buffering, for multipart uploads. The `Host` header passes through unchanged, because a signed URL includes the host in its signature.
- **The `karta-app` image** (`apps/karta-app/Dockerfile`, build context the repository root): Node from `.node-version`, the server's production dependencies, and the built SPA. It runs as a non-root user without a package manager. It keeps the repository layout under `/app`, because the server finds its migrations, basemap seed and starting styles relative to its own modules. It migrates the database at start (`KARTA_MIGRATE_ON_START`), and its health check follows `KARTA_SERVER_ROLE`. `.pnpmfile.cjs` keeps better-auth's optional peers (drizzle-kit, vitest, react) from being linked to the workspace's dev tools, which would otherwise put them in the image. Compose builds it, or run `docker build -f apps/karta-app/Dockerfile .`.
- **Bundled glyphs in the `karta-app` image** (D-064): a build stage builds build_pbf_glyphs (the worker's version, on the worker's base image), downloads the Noto Sans TTFs pinned in `deploy/fonts/fonts.json`, checks their sha256 and builds the glyphs. Only the glyphs reach the runtime image, at `/app/apps/karta-app/server/glyphs` (about 4 MB), with the font licence at `/app/deploy/fonts/OFL.txt`. Building the image needs network access to GitHub.
- Leave optional secrets out of `.env` rather than setting them empty: an empty `KARTA_TILE_TOKEN_PREVIOUS_SECRET`, `KARTA_ADMIN_EMAIL` or `KARTA_ADMIN_PASSWORD` fails validation at start.
- Certificates live in the `caddy-data` volume. After editing the Caddyfile: `docker compose exec caddy caddy reload --config /etc/caddy/Caddyfile`.
- **Smoke test**: `scripts/prod-smoke.sh <app-url> <storage-url>` checks a running stack from outside: the SPA and its assets, health, the public URL in OGC links, sign-in and the Origin check, the tile-token exchange, storage reaching RustFS, the release version in `/api/health`, and the three OpenAPI documents and the `/docs/api` page without a session. With `SMOKE_TABLE=schema.table` it also registers that table, refreshes it and checks that no column changed, serves it publicly, checks tiles, revalidation and the style through the proxy, and deletes the layer again. With `SMOKE_UPLOAD` (`single` by default, `multipart`, `both` or `none`) it uploads a generated GeoJSON straight to storage, waits for the ingest job, fetches a tile of the new private layer with a tile token, then deletes the layer and waits for the worker to drop its table; this needs Hatchet and a worker. With `SMOKE_ASSETS` (`true` by default) it fetches a bundled glyph range, makes a sprite set with one icon and fetches the built sheets, checks that an SVG with a script is refused, and gives the uploaded layer a style with the icon and a label, checked in the assembled style and through OGC API Styles; everything is deleted again. With `SMOKE_MAPS` (`true` by default) it makes a map of the uploaded layer, saves it with an opacity and a view, checks that a save from a stale revision is refused and that the assembled map style is right, then deletes the map. With `SMOKE_SHARE` (`true` by default) it also makes that map public and reads the private layer's tile through it anonymously (and not without `?map=`), opens the viewer page, issues a map key, exchanges it without a session and reads a tile with it directly, then revokes it and checks both are refused. With `SMOKE_CACHE` (`true` by default) it switches the uploaded layer to cached mode, checks a miss, a hit and a 304 by `X-Karta-Cache`, a miss after refresh, the cache statistics, emptying the cache with a purge job, that purge jobs are hidden from the default jobs list, and switching back to live. With `SMOKE_PUBLISH` (`true` by default) it publishes the uploaded layer as PMTiles, reads a tile gzip-compressed and unzipped, a 304 and TileJSON from the build, follows the file redirect to a signed URL and range-reads the header, rebuilds, and switches back to live. CI runs it against the `prod` profile with the worker and both upload paths. With `SMOKE_FEATURES` (`true` by default) it reads the uploaded layer through OGC API Features: refused anonymously, 200 features in four pages by `next` links with no repeats, a bbox, the attribute filter `n=5`, `crs=EPSG:3857` with its `Content-Crs`, one feature by id, the queryables, an unknown parameter refused, and the item API with its exact count; the roles check then sees the row rule narrow the items too. With `SMOKE_ROLES` (`true` by default) it makes a role and a user, sets the user's password through the invite link (once only), signs in as the user, checks that the private layer is refused without a permission; that a map holding it, shared with the role by an admin, asks first, shows in the user's map list read-only, lets the user read the layer through the map and not without it, and no longer after unsharing; that the layer is read whole with a permission, and narrowed by the row rule `n < 10` while an admin still reads it whole; that an unknown attribute in a rule is refused; that switching to cached is refused while the rule exists and succeeds with `dropRowRules`, turning the rule into whole-layer read; and that disabling the user ends their session. The user and role are deleted again. With `SMOKE_REMOTE_HOST` (the name or address under which kartaCMS reaches the machine running the script: `127.0.0.1` for the dev servers, `host.docker.internal` for the image on Docker Desktop, the Compose network's gateway in CI) it starts a stub tile server (`scripts/smoke/remote-stub.py`) and checks remote layers: an unproxied one's style points at the stub and `/ogc` doesn't list it; a proxied one with a secret in a header and a query parameter, whose tile arrives only with the secret; that no client path or query reaches the stub; that the secret appears in no API response or style; and that a private address not on the list is refused. The server needs `KARTA_SECRETS_KEY` and the host in `KARTA_PROXY_ALLOW_PRIVATE`; `SMOKE_REMOTE_BIND` sets where the stub listens. With `SMOKE_SMTP_PORT` (the port that the server's `KARTA_SMTP_URL` points at on this machine) and email on, it starts a stub SMTP server (`scripts/smoke/smtp-stub.py`) and checks that creating a user reports the invite as sent and emails the same link, that the emailed link sets a password, and that forgot password answers alike for a known and an unknown address and emails a working reset link to the known one only; `SMOKE_SMTP_BIND` sets where it listens. With `SMOKE_CATALOGUE` (`true` by default), while the share check's map is public, it turns the catalogue on, finds the map by its title in `/pub/catalogue` and checks that the private layer is not listed, the preview tags of `/explore` and `/m/<slug>`, `robots.txt` and `sitemap.xml`, then puts the setting back as it was. With `SMOKE_EDITS` (`true` by default) it edits the uploaded layer's feature `n=5` through the item API and reads the change back from OGC API Features and a changed z0 tile, checks that a stale etag is refused with 412 and a line in the point layer with `invalid_geometry`, adds and deletes a point, puts the value back, and reads the four edits from the edit history. With `SMOKE_EXPORTS` (`true` by default) it exports the uploaded layer in every format, one at a time: a GeoPackage of all 200 features, a GeoJSON narrowed by `n=5`, a CSV in Web Mercator inside a box, Shapefile, FlatGeobuf and KML. It makes the uploaded CSV layer's `name` searchable (refusing a number column), and checks that a private map holding it refuses an anonymous search, finds five features by name for an admin's token and says so in its style, and that `/pub/geocode` answers 404 `geocoder_off` unless a geocoder is set (D-134, D-135). It downloads each through its signed URL as an attachment and checks the first bytes. In the roles check, the user's export holds only the 10 rows the row rule allows, the user can't fetch the admin's export, and deleted exports can no longer be downloaded.
- **Rasters** (D-106): `KARTA_RASTER_MAX_PIXELS` (2,500,000,000) and `KARTA_RASTER_MAX_ZOOM` (22), worker only. Raster processing also uses `KARTA_BUILD_TIMEOUT_SECONDS`, and needs free temp space of 3 × the upload.
- **Exports** (D-097 to D-100): `KARTA_EXPORT_TTL_HOURS` (168), `KARTA_EXPORT_MAX_FEATURES` (1,000,000), `KARTA_EXPORT_MAX_BYTES` (2 GiB), `KARTA_EXPORT_TIMEOUT_SECONDS` (3,600) and `KARTA_EXPORT_CONCURRENCY` (2, worker). Compose passes them to `karta-app` and the worker.
- **Email** (D-120): `KARTA_SMTP_URL` (`smtp://user:password@host:587`, or `smtps://` for TLS from the start; URL-encode the user and password) and `KARTA_MAIL_FROM` (`Karta <karta@example.org>`). Both unset: no email, and admins copy invite and reset links as before; only one set: `karta-app` refuses to start. `/api/health` reports `"email": true` when it is on. In the `dev` profile, Mailpit catches mail: point the host dev server at `smtp://localhost:1025` and read it at `http://localhost:8025`.
- **Single sign-on** (D-137): `KARTA_OIDC_ISSUER`, `KARTA_OIDC_CLIENT_ID` and `KARTA_OIDC_CLIENT_SECRET`, all three or none; register `<KARTA_PUBLIC_APP_URL>/api/auth/callback/oidc` as the redirect URI. Optional: `KARTA_OIDC_NAME` (the button), `KARTA_OIDC_SCOPES` (`openid email profile`), `KARTA_OIDC_TRUST_EMAIL` (link by email without `email_verified`, for Entra ID), `KARTA_OIDC_CREATE_USERS` with `KARTA_OIDC_DEFAULT_ROLE` (never an admin role), and `KARTA_OIDC_ROLE_CLAIM` with `KARTA_OIDC_ROLE_MAP` (`{"group":"Role"}`, re-read at each sign-in). `karta-app` reaches the provider's discovery, JWKS and token endpoints itself; the browser reaches its sign-in page. Password sign-in stays, so a provider outage never locks the first admin out. `.env.example` has examples for Keycloak, Entra ID and Google.
- **Client address and rate limits** (D-121): `KARTA_TRUST_PROXY=true` takes the client address from the last `X-Forwarded-For` entry; Compose's `prod` profile sets it because Caddy is in front. Leave it off when `karta-app` is reached directly. Sign-in, the other auth endpoints and forgot password are limited per address, in memory, per replica.
- **Remote layers and the proxy** (D-091 to D-094): `KARTA_SECRETS_KEY` (32 bytes, base64) encrypts proxy secrets; without it, no secret can be saved. To rotate it, move the old key to `KARTA_SECRETS_PREVIOUS_KEY`, set a new one, then save each secret again. The proxy refuses internal addresses unless the operator lists host names or CIDR ranges in `KARTA_PROXY_ALLOW_PRIVATE`; cloud metadata addresses stay refused. `KARTA_PROXY_TIMEOUT_MS`, `KARTA_PROXY_MAX_BYTES`, `KARTA_PROXY_MAX_IN_FLIGHT`, `KARTA_PROXY_QUEUE` and `KARTA_PROXY_QUEUE_TIMEOUT_MS` set its limits (10 s, 8 MiB, 16 per host, 64 waiting for at most 2 s).
- **Release version** (D-110): the root `package.json` `version`. The image copies that file; `GET /api/health` and the OpenAPI documents report it.
- The admin SPA answers a missing file with 404, never with its `index.html`. Vite's hashed `/assets/*` files are cached for a year; `index.html` is revalidated on every load, so a deploy reaches browsers at once.

- **Backup, restore and upgrade**: [`docs/operations.md`](../operations.md) (D-130, D-131). `scripts/backup.sh` and `scripts/restore.sh` handle the Compose deployment; CI runs the round trip after the smoke test.

### Published images

Each version tag (`vX.Y.Z`) publishes three images to GHCR, for linux/amd64 and linux/arm64, through `.github/workflows/release.yml`. The same workflow creates the GitHub Release from the version's section of `CHANGELOG.md`.

| Image | Tags |
|---|---|
| `ghcr.io/mikoding9/kartacms/karta-app` | `X.Y.Z`, `X.Y`, `latest` |
| `ghcr.io/mikoding9/kartacms/karta-worker` | the `prod` target |
| `ghcr.io/mikoding9/kartacms/postgres-postgis` | the image from `deploy/postgres` |

- All three carry the same tags. `latest` is the newest release that isn't a pre-release.
- The workflow refuses a tag that doesn't match `package.json`'s `version` or has no section in `CHANGELOG.md`. It runs the worker's tool check on both architectures before tagging anything.
- **Running them with Compose instead of building:** set `KARTA_APP_IMAGE`, `KARTA_WORKER_IMAGE` and `KARTA_POSTGRES_IMAGE` in `.env` to the published names with one exact version (`.env.example` has them commented out). Then pull them and start without building:

  ```sh
  docker compose --profile prod pull postgres karta-app karta-worker
  docker compose --profile prod up -d --no-build
  ```

  Without these settings, Compose builds the images locally, as before.
- To release: set `version` in `package.json`, move the *Unreleased* lines of `CHANGELOG.md` into a section for the version, commit, then push an annotated tag `vX.Y.Z`. The workflow can also be run by hand for an existing tag.

## Local development

Plain HTTP on localhost.

| What you start | What runs | Use |
|---|---|---|
| `dev` profile | The dependencies and `karta-worker-dev` | Daily development. The `karta-app` dev servers (Hono and Vite) run on the host, and Vite's dev proxy forwards `/api`, `/ogc` and `/pub`. |
| `prod` profile with a localhost env file | The dependencies, the built `karta-app` and `karta-worker`, and Caddy serving `http://app.localhost` and `http://storage.localhost` | A production-like check before a release. The two public-URL settings point at those two addresses. |

Details:

- Published ports bind to `127.0.0.1` by default; Docker's published ports bypass host firewalls.
- The worker runs in its container in development too, so GDAL and tippecanoe never need installing on the host.
- In development the browser reaches RustFS directly on its own port. Do not put storage behind Vite's proxy: a signed URL includes the host in its signature.
- Development and production differ in the env file (the two public URLs and the bind address) and in which profile runs.
- Images must run on arm64 (Apple Silicon) as well as amd64.

## Database roles

kartaCMS never needs superuser at runtime (D-047).

| Role | Used by | Rights |
|---|---|---|
| `karta_owner` | The migration step only | CREATE on the `karta` database; owns the `karta` and `karta_data` schemas; runs migrations |
| `karta_app` | `karta-app` | Read/write on tables in `karta`, no DDL, SELECT on registered user tables |
| `karta_worker` | `karta-worker` | Read/write on `jobs`, `builds`, `exports`, `tile_cache`; INSERT and UPDATE on `layers`, `styles`, `uploads`; SELECT on registered user tables; DDL only in `karta_data` (D-049) |
| `hatchet` | Hatchet Lite | Its own database; no access to `karta` |

- kartaCMS takes a database URL for the app, and optional separate URLs for migrations and for the worker, which default to the first.
- The Compose setup creates and uses the separate roles. Someone who brings one PostgreSQL URL can run everything on it, provided that role may create the `karta` and `karta_data` schemas.
- Settings and grants follow one code path whichever setup is used (D-050):
  - `statement_timeout` is set on each connection from configuration, never with `ALTER ROLE`;
  - grants to the named roles in migrations run only if the role exists;
  - the worker grants SELECT on each table it creates in `karta_data` to `karta_app` if that role exists, and the Compose init script also sets `ALTER DEFAULT PRIVILEGES` for the same effect.
- PostGIS must already be enabled. On a database someone else manages, `karta-app` checks for it at start and fails with a clear message.
- The database owner grants USAGE and SELECT on user schemas and tables to `karta_app` and `karta_worker`. kartaCMS cannot grant itself access.
- If the app's database URL points at a transaction-mode pooler, the catalog cache's LISTEN connection must still reach PostgreSQL directly.

## Option B: Kubernetes (a sketch, not shipped)

- An ingress in front of `karta-app`, one deployment with two or more stateless replicas, role flag left at its default.
- `karta-worker` as a deployment scaled by queue length.
- Hatchet Lite, or the full Hatchet chart for high throughput.
- PostgreSQL and object storage outside the cluster as managed services, or an operator and RustFS in the cluster.

## Diagram: the prod profile on one machine

```mermaid
flowchart TB
  browser["Browsers and map clients"]
  subgraph machine["One machine, Docker Compose"]
    subgraph prod["prod profile"]
      caddy["Caddy<br/>TLS, two hostnames"]
      app["karta-app"]
      worker["karta-worker"]
    end
    subgraph always["no profile: always started, ports on 127.0.0.1"]
      hatchet[["Hatchet Lite"]]
      pg[("PostgreSQL + PostGIS<br/>databases: karta, hatchet")]
      rustfs[("RustFS")]
    end
  end
  browser -->|"HTTPS"| caddy
  caddy -->|"app hostname"| app
  caddy -->|"storage hostname"| rustfs
  app -->|"as karta_app"| pg
  app --> rustfs
  app --> hatchet
  worker --> hatchet
  worker -->|"as karta_worker"| pg
  worker --> rustfs
  hatchet -->|"as hatchet"| pg
```

## Diagram: the dev profile

```mermaid
flowchart TB
  browser["Browser on the host"]
  subgraph host["Host"]
    vite["Vite dev server<br/>proxies /api, /ogc and /pub"]
    hono["Hono dev server"]
  end
  subgraph compose["Docker Compose"]
    workerdev["karta-worker-dev<br/>source mounted, reloads"]
    hatchet[["Hatchet Lite"]]
    pg[("PostgreSQL + PostGIS")]
    rustfs[("RustFS")]
  end
  browser --> vite
  vite -->|"/api, /ogc, /pub"| hono
  browser -->|"directly, own port"| rustfs
  hono -->|"127.0.0.1"| pg
  hono -->|"127.0.0.1"| rustfs
  hono -->|"127.0.0.1"| hatchet
  workerdev --> hatchet
  workerdev --> pg
  workerdev --> rustfs
  hatchet --> pg
```
