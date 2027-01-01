# Deployment

## What version 1 ships

Docker Compose building blocks, combined into presets (D-035, D-144), that pull the published images, and a deploy bundle with each release for running them without the source (D-147). No Helm chart.

## Blocks and presets

Each part of the system is a **block** in `deploy/compose/`, which can run on its own:

| Block | Services | Published ports |
|---|---|---|
| `postgres.yaml` | PostgreSQL + PostGIS; creates kartaCMS's roles and the `karta` and `hatchet` databases on first start | 5432 on `KARTA_BIND_ADDRESS` |
| `storage.yaml` | RustFS, and `rustfs-init`, which creates the bucket, sets its CORS rules and makes the limited keys of karta-app, karta-worker and the backup (deployment-side, rule 5; D-221) | 9000 and 9001 on `KARTA_BIND_ADDRESS` |
| `hatchet.yaml` | Hatchet Lite | 8888 and 7077 on `KARTA_BIND_ADDRESS` |
| `worker.yaml` | `karta-worker`, the published image | None |
| `app.yaml` | `karta-app`, the published image: SPA, API and tiles | 3000 (`KARTA_APP_PORT`) on `KARTA_BIND_ADDRESS` |
| `background.yaml` | `karta-background`: the same image for background work only (D-185), with the app block's settings | None |
| `caddy.yaml` | Caddy: TLS, the app site, and the storage site for the bundled RustFS | 80 and 443 on `KARTA_PUBLIC_BIND_ADDRESS` |
| `dev.yaml` | `karta-worker-dev` (the worker's dev target, source mounted, reloads), Mailpit, `sample-data` | Mailpit's 1025 and 8025 on `KARTA_BIND_ADDRESS` |

A **preset** in `deploy/` includes blocks and declares the start-up order between the services it holds (D-147 moved them there from the root):

| Preset | Holds | For |
|---|---|---|
| `deploy/compose.yaml` | every block but `background.yaml` and `dev.yaml` | One machine (option A). |
| `deploy/compose.external-s3.yaml` | the same without storage | One machine, with the storage of a provider such as AWS S3 (D-271). |
| `deploy/compose.dev.yaml` | PostgreSQL, storage, Hatchet and `dev.yaml` | Development; the `karta-app` dev servers run on the host. |
| `deploy/compose.utils.yaml` | PostgreSQL and storage | Backing services, when no provider gives them. |
| `deploy/compose.hatchet.yaml` | Hatchet Lite | Hatchet on its own. |
| `deploy/compose.storage.yaml` | storage | RustFS on its own. |
| `deploy/compose.worker.yaml` | `karta-worker` | A worker machine. |
| `deploy/compose.app.yaml` | `karta-app` | Karta behind a proxy of your own, with `compose.worker.yaml`. |
| `deploy/compose.background.yaml` | `karta-background` | Background work apart from requests, beside a preset with `karta-app` or on a machine of its own. |
| `deploy/compose.full.yaml` | `karta-app`, `karta-worker` and Caddy | Karta against PostgreSQL, S3 and Hatchet run elsewhere. |

- **Choosing and combining:** `COMPOSE_FILE` in `.env` lists presets, separated by `:`, so every plain `docker compose` command (and the scripts) acts on that combination; run them from the directory that holds `.env`. For example `deploy/compose.full.yaml:deploy/compose.hatchet.yaml` is Karta and Hatchet Lite against managed PostgreSQL and S3. Two presets that include the same block are fine: Compose reads it once. Combine presets, not blocks: Compose resolves a later file's paths from the first file's directory, so a block named after a preset would mount the wrong paths. Don't pass `--project-directory` either, for the same reason.
- **Images** (D-147): `karta-app` and `karta-worker` are pulled from GHCR, at `KARTA_VERSION` (`latest` when unset), or whatever `KARTA_APP_IMAGE` and `KARTA_WORKER_IMAGE` name. `deploy/compose.build.yaml` builds them from a checkout instead: `docker compose -f deploy/compose.build.yaml build` tags `kartacms/karta-app:local` and `kartacms/karta-worker:local`, and `.env` names those. It is a build file, not a preset, so it never adds a service to a combination.
- **Every connection comes from `.env`**, and defaults to the bundled service by its Compose name: `KARTA_DATABASE_URL`, `KARTA_MIGRATION_DATABASE_URL`, `KARTA_WORKER_DATABASE_URL`, `KARTA_LISTEN_DATABASE_URL`, `KARTA_STORAGE_ENDPOINT`, `HATCHET_CLIENT_HOST_PORT`, `HATCHET_CLIENT_TLS_STRATEGY`, `HATCHET_CLIENT_SERVER_URL` (Hatchet's REST API, for both the app and the worker) and `HATCHET_DATABASE_URL` (Hatchet Lite's own). `.env.example` shows each.
- **Start-up order:** blocks never wait on each other (Compose refuses a project where a service waits for one that isn't in it). `karta-app` and the worker wait up to two minutes at start for PostgreSQL, and the worker for Hatchet, so any combination comes up without a restart. A `karta-app` that doesn't migrate (`KARTA_MIGRATE_ON_START=false`, as `karta-background`) waits as long for the replica that does, and then stops with a message. A refused password or a missing database stops them at once.
- **The worker's container has the fewest rights** (D-223), as it opens files from strangers: no capabilities, no new privileges, a read-only image, at most 4096 processes and 3 GB of memory. `KARTA_WORKER_MEMORY` changes the last one, 0 is no limit. It writes to `/tmp` only, the volume `worker-tmp`: on disk, as a raster needs three times its size there, and shared by the workers of a machine. It holds nothing to back up.
- **Never run the dev worker beside another worker on the same Hatchet**: two workers would pull from one queue with different code.
- Ports other than Caddy's bind to `KARTA_BIND_ADDRESS`, `127.0.0.1` by default; Docker's published ports bypass host firewalls. To serve another machine, use a private-network address: PostgreSQL, Hatchet Lite and RustFS speak no TLS there.
- `karta-app`, the worker, Caddy and Hatchet Lite reach services on their own machine, outside Compose, as `host.docker.internal`.
- **Each process of the bundled PostgreSQL has a memory limit** (D-253): `deploy/postgres/start.sh` sets `ulimit -v` for the server to two fifths of the memory of its container or of the machine, whichever is smaller. Below 2.5 GB it is 1 GB, or half of the memory if that is less, and never less than 512 MB. PostGIS computes outside `work_mem`, and one union of a few thousand crossing shapes can take gigabytes. Without the limit the system kills that process, and PostgreSQL then restarts all connections; with it, only that statement fails. `KARTA_POSTGRES_PROCESS_MEMORY` sets another limit (`512m`, `4g`), 0 none. It must be more than `shared_buffers` plus about 400 MB.
- The PostgreSQL image is `imresamu/postgis` (Alpine), pinned by digest (D-147): a multi-arch build of the PostGIS Docker images by one of their maintainers, because `postgis/postgis` publishes amd64 images only, and its Debian tags lag PostgreSQL's minor releases. `KARTA_POSTGRES_IMAGE` replaces it. On first start it runs `deploy/postgres/setup.sql` (see [Database roles](#database-roles)). Its databases sort text bytewise (musl); nothing in kartaCMS depends on a collation. It runs under an init process (`init: true`, D-223); with a PostgreSQL container of your own, use `docker run --init`.
- Hatchet Lite generates its own keys on first start. The API token of `karta-app` and the worker is created once with `deploy/hatchet/create-token.sh`, which writes it to `.env`. It lasts 5 years (`--days` for another lifetime), and [Karta warns](../operations.md#hatchets-token) from 30 days before the end (D-223). `HATCHET_ADMIN_PASSWORD` needs 8 to 64 characters, with upper case, lower case and a digit. Sign-up in its dashboard is off; `HATCHET_ALLOW_SIGNUP=true` opens it (D-223).
- In development, `sample-data` loads Natural Earth tables into a `sample` schema and grants kartaCMS's roles read access, as a database owner would.

## Option A: one machine, Docker Compose (production)

`deploy/compose.yaml`. Six containers:

| Container | Notes |
|---|---|
| Caddy | TLS with automatic certificates. Two hostnames: one for the app, one for storage. The only ports published beyond localhost (80, 443). |
| `karta-app` | SPA, API, tiles and background work in one process |
| `karta-worker` | Published image |
| Hatchet Lite | |
| PostgreSQL + PostGIS | Two databases: `karta` (schemas `karta` and `karta_data`) and `hatchet`, each with its own roles. Volume. |
| RustFS | Volume. Reached by browsers through Caddy. |

Browsers must reach object storage as well as `karta-app`, because public files and signed URLs are read straight from storage.

**Without the source**, from the deploy bundle attached to each [release](https://github.com/mikoding9/kartacms/releases) (`kartacms-deploy-X.Y.Z.tar.gz`, made by `scripts/deploy-bundle.sh`): it holds the presets and blocks (not the development ones), the Caddy, PostgreSQL, RustFS and Hatchet files they mount, the backup, restore, `fill-secrets`, `db-setup` and `storage-setup` scripts, and an `.env.example` with `COMPOSE_FILE=deploy/compose.yaml`, `KARTA_VERSION` set to the release, and the `*.localhost` addresses of the production-like check.

```sh
# first check where it comes from: docs/operations.md, "Check a release before running it"
tar -xzf kartacms-deploy-X.Y.Z.tar.gz && cd kartacms-X.Y.Z
cp .env.example .env              # set the two public URLs and KARTA_STORAGE_CORS_ORIGINS
scripts/fill-secrets.sh           # a random value for every change-me value
docker compose pull
docker compose up -d hatchet-lite # first: karta-app doesn't start without a token
deploy/hatchet/create-token.sh    # once: waits for Hatchet, writes HATCHET_CLIENT_TOKEN to .env
docker compose up -d              # the rest
```

**From a checkout**, the same with `COMPOSE_FILE=deploy/compose.yaml` in `.env`; to run the code of the checkout rather than a release, build the images first (see Images above).

### Settings and behaviour

- **Caddy's two site addresses are the two public URLs** (`deploy/caddy/Caddyfile`), so they are set once. Each must be `scheme://host`, with no path and no trailing slash: Caddy reads a path as a matcher, and every other path would then fail. Use the default ports, because only 80 and 443 are published.
  - An `https://` URL gets a certificate automatically. That needs public DNS for both hostnames and ports 80 and 443 reachable. `KARTA_ACME_EMAIL` is optional.
  - An `http://` URL is served as plain HTTP: the production-like check uses `http://app.localhost` and `http://storage.localhost`, which browsers and curl resolve to the loopback address.
- Caddy publishes on `KARTA_PUBLIC_BIND_ADDRESS` (`0.0.0.0` by default; `127.0.0.1` for the local check). PostgreSQL, RustFS, Hatchet and `karta-app` still publish only on `KARTA_BIND_ADDRESS`, `127.0.0.1` by default.
- Caddy serves the storage site only with `KARTA_CADDY_STORAGE=on`, which `deploy/compose.yaml` sets: it imports `deploy/caddy/storage-on.caddy`, which proxies to `KARTA_CADDY_STORAGE_UPSTREAM` (`rustfs:9000`). Only `/<bucket>` and what is under it goes through: RustFS serves its admin interface, internal calls and health check on the same port, and those answer 404 here (D-221). With a provider's S3, leave it off: the public storage URL is the provider's, and Caddy must not ask for its certificate.
- **HSTS** (D-223): Caddy tells browsers to use only HTTPS for the two public hosts, for a year after each visit. It does so only on `https://` addresses and never for `localhost`, and says nothing about other names of the domain (no `includeSubDomains`, no `preload`). A browser applies it to every port of the host, so another service there on plain HTTP stops working in browsers. `KARTA_HSTS_SECONDS` sets another time. `0` turns it off, also in browsers that have it, once they visit again over HTTPS: do that before going back to `http://`. A proxy of your own sets its own header.
- **Sign-in cookies** (D-257): over HTTPS they carry the `__Host-` prefix, so a browser takes them only from the app's own host, with `Path=/` and no `Domain`. A proxy in front must not rewrite `Set-Cookie` (no added `Domain`, no other path). Several installations under one parent domain: [`operations.md`](../operations.md#several-installations-under-one-parent-domain).
- `KARTA_STORAGE_CORS_ORIGINS` must include the public app URL: `rustfs-init` sets the bucket's CORS rules from it.
- **App site**: text responses and JSON are compressed; vector tiles come gzipped from `karta-app` (D-218). Caddy marks the ETag of a compressed response and removes the mark from `If-None-Match` before passing it on, so tile revalidation still ends in 304. Responses carry `X-Content-Type-Options: nosniff` and a referrer policy, and no `Server` header. The Content Security Policy comes from `karta-app` itself (D-182), so it is there behind any proxy.
- **Storage site**: no compression (it would break range requests and object ETags), no body size limit and no buffering, for multipart uploads. The `Host` header passes through unchanged, because a signed URL includes the host in its signature.
- **The `karta-app` image** (`apps/karta-app/Dockerfile`, build context the repository root): Node from `.node-version`, the server's production dependencies, and the built SPA. It runs as a non-root user without a package manager. It keeps the repository layout under `/app`, because the server finds its migrations, basemap seed and starting styles relative to its own modules. It migrates the database at start (`KARTA_MIGRATE_ON_START`), and its health check follows `KARTA_SERVER_ROLE`. `.pnpmfile.cjs` keeps better-auth's optional peers (drizzle-kit, vitest, react) from being linked to the workspace's dev tools, which would otherwise put them in the image. `deploy/compose.build.yaml` builds it, or run `docker build -f apps/karta-app/Dockerfile .`.
- **Bundled glyphs in the `karta-app` image** (D-064): a build stage builds build_pbf_glyphs (the worker's version, on the worker's base image), downloads the Noto Sans TTFs pinned in `deploy/fonts/fonts.json`, checks their sha256 and builds the glyphs. Only the glyphs reach the runtime image, at `/app/apps/karta-app/server/glyphs` (about 4 MB), with the font licence at `/app/deploy/fonts/OFL.txt`. Building the image needs network access to GitHub.
- **The secrets of `.env.example` work only on this machine** (D-223): with a public app URL that is not `localhost`, a name under `.localhost` or a loopback address, `karta-app` and `karta-worker` don't start while a value begins with `change-me`, and name the settings. `scripts/fill-secrets.sh` gives each a random value before the first start. It changes nothing once there is data, which it takes from a token in `.env` or a data volume of the Compose project. How to change one later: [Replace a secret](../operations.md#replace-a-secret).
- Leave optional secrets out of `.env` rather than setting them empty: an empty `KARTA_TILE_TOKEN_PREVIOUS_SECRET`, `KARTA_ADMIN_EMAIL` or `KARTA_ADMIN_PASSWORD` fails validation at start.
- Certificates live in the `caddy-data` volume. After editing the Caddyfile: `docker compose exec caddy caddy reload --config /etc/caddy/Caddyfile`.
- **Smoke test**: `scripts/prod-smoke.sh <app-url> <storage-url>` checks a running stack from outside: the SPA and its assets, health, the public URL in OGC links, sign-in and the Origin check, the tile-token exchange, storage reaching RustFS, the release version in `/api/health`, and the three OpenAPI documents and the `/docs/api` page without a session. With `SMOKE_TABLE=schema.table` it also registers that table, refreshes it and checks that no column changed, serves it publicly, checks tiles, revalidation and the style through the proxy, and deletes the layer again. With `SMOKE_UPLOAD` (`single` by default, `multipart`, `both` or `none`) it uploads a generated GeoJSON straight to storage, waits for the ingest job, fetches a tile of the new private layer with a tile token, then deletes the layer and waits for the worker to drop its table; this needs Hatchet and a worker. With `SMOKE_ASSETS` (`true` by default) it fetches a bundled glyph range, makes a sprite set with one icon and fetches the built sheets, checks that an SVG with a script is refused, and gives the uploaded layer a style with the icon and a label, checked in the assembled style and through OGC API Styles; everything is deleted again. With `SMOKE_MAPS` (`true` by default) it makes a map of the uploaded layer, saves it with an opacity and a view, checks that a save from a stale revision is refused and that the assembled map style is right, then deletes the map. With `SMOKE_SHARE` (`true` by default) it also makes that map public and reads the private layer's tile through it anonymously (and not without `?map=`), opens the viewer page, issues a map key, exchanges it without a session and reads a tile with it directly, then revokes it and checks both are refused. With `SMOKE_CACHE` (`true` by default) it switches the uploaded layer to cached mode, checks a miss, a hit and a 304 by `X-Karta-Cache`, a miss after refresh, the cache statistics, emptying the cache with a purge job, that purge jobs are hidden from the default jobs list, and switching back to live. With `SMOKE_PUBLISH` (`true` by default) it publishes the uploaded layer as PMTiles, reads a tile gzip-compressed and unzipped, a 304 and TileJSON from the build, follows the file redirect to a signed URL and range-reads the header, rebuilds, and switches back to live. CI runs it against `deploy/compose.yaml`, from a deploy bundle made of the pull request, with the worker and both upload paths, then against a split stack (below). With `SMOKE_FEATURES` (`true` by default) it reads the uploaded layer through OGC API Features: refused anonymously, 200 features in four pages by `next` links with no repeats, a bbox, the attribute filter `n=5`, `crs=EPSG:3857` with its `Content-Crs`, one feature by id, the queryables, an unknown parameter refused, and the item API with its exact count; the teams check then sees the row rule narrow the items too. With `SMOKE_ROLES` (`true` by default) it makes a team and a Viewer in it, sets the user's password through the invite link (once only), signs in as the user, checks that the private layer is refused without a permission; that a map holding it, shared with the team by an admin, asks first, shows in the user's map list read-only, lets the user read the layer through the map and not without it, and no longer after unsharing; that the layer is read whole with a permission, and narrowed by the row rule `n < 10` while an admin still reads it whole; that in a second team with a rule of its own the user reads the rows of either, and no longer once that team is deleted; that an unknown attribute in a rule is refused; that switching to cached is refused while the rule exists and succeeds with `dropRowRules`, turning the rule into whole-layer read; that the commands of `docs/automation.md`, taken from the page, upload a file with a write key and replace its layer's data (needs `jq`); that the same user, as a Publisher in a team that may make things public, is refused an upload without a team, uploads into the team, renames the new layer and makes it and a map of it public, deletes both, and is refused on a layer the team only reads, on permissions and on people (D-169, D-170); and that disabling the user ends their session. The user and team are deleted again. With `SMOKE_REMOTE_HOST` (the name or address under which kartaCMS reaches the machine running the script: `127.0.0.1` for the dev servers, `host.docker.internal` for the image on Docker Desktop, the Compose network's gateway in CI) it starts a stub tile server (`scripts/smoke/remote-stub.py`) and checks remote layers: an unproxied one's style points at the stub and `/ogc` doesn't list it; a proxied one with a secret in a header and a query parameter, whose tile arrives only with the secret; that no client path or query reaches the stub; that the secret appears in no API response or style; and that a private address not on the list is refused. The server needs `KARTA_SECRETS_KEY` and the host in `KARTA_PROXY_ALLOW_PRIVATE`; `SMOKE_REMOTE_BIND` sets where the stub listens. With `SMOKE_SMTP_PORT` (the port that the server's `KARTA_SMTP_URL` points at on this machine) and email on, it starts a stub SMTP server (`scripts/smoke/smtp-stub.py`) and checks that creating a user reports the invite as sent and emails the same link, that the emailed link sets a password, and that forgot password answers alike for a known and an unknown address and emails a working reset link to the known one only; `SMOKE_SMTP_BIND` sets where it listens. With `SMOKE_CATALOGUE` (`true` by default), while the share check's map is public, it turns the catalogue on, finds the map by its title in `/pub/catalogue` and checks that the private layer is not listed, the preview tags of `/explore` and `/m/<slug>`, `robots.txt` and `sitemap.xml`, then puts the setting back as it was. With `SMOKE_EDITS` (`true` by default) it edits the uploaded layer's feature `n=5` through the item API and reads the change back from OGC API Features and a changed z0 tile, checks that a stale etag is refused with 412 and a line in the point layer with `invalid_geometry`, adds and deletes a point, puts the value back, and reads the four edits from the edit history. With `SMOKE_EXPORTS` (`true` by default) it exports the uploaded layer in every format, one at a time: a GeoPackage of all 200 features, a GeoJSON narrowed by `n=5`, a CSV in Web Mercator inside a box, Shapefile, FlatGeobuf and KML. It makes the uploaded CSV layer's `name` searchable (refusing a number column), and checks that a private map holding it refuses an anonymous search, finds five features by name for an admin's token and says so in its style, and that `/pub/geocode` answers 404 `geocoder_off` unless a geocoder is set (D-134, D-135). It downloads each through its signed URL as an attachment and checks the first bytes. In the teams check, the user's export holds only the 10 rows the row rule allows, the user can't fetch the admin's export, and deleted exports can no longer be downloaded.
- **Rasters** (D-106): `KARTA_RASTER_MAX_PIXELS` (2,500,000,000) and `KARTA_RASTER_MAX_ZOOM` (22), worker only. Raster processing also uses `KARTA_BUILD_TIMEOUT_SECONDS`, and needs free temp space of 3 × the upload.
- **Exports** (D-097 to D-100): `KARTA_EXPORT_TTL_HOURS` (168), `KARTA_EXPORT_MAX_FEATURES` (1,000,000), `KARTA_EXPORT_MAX_BYTES` (2 GiB), `KARTA_EXPORT_TIMEOUT_SECONDS` (3,600) and `KARTA_EXPORT_CONCURRENCY` (2, worker). Compose passes them to `karta-app` and the worker.
- **Email** (D-120): `KARTA_SMTP_URL` (`smtp://user:password@host:587`, or `smtps://` for TLS from the start; URL-encode the user and password) and `KARTA_MAIL_FROM` (`Karta <karta@example.org>`). Both unset: no email, and admins copy invite and reset links as before; only one set: `karta-app` refuses to start. `/api/health` reports `"email": true` when it is on. In development, `deploy/compose.dev.yaml`'s Mailpit catches mail: point the host dev server at `smtp://localhost:1025` and read it at `http://localhost:8025`.
- **Single sign-on** (D-137, D-167, D-194): `KARTA_SSO_TYPE` (`oidc`, `github` or `oauth2`) with `KARTA_SSO_CLIENT_ID` and `KARTA_SSO_CLIENT_SECRET`; register `<KARTA_PUBLIC_APP_URL>/api/auth/callback/<type>` as the redirect URI. `oidc` also needs `KARTA_SSO_ISSUER`. `oauth2` needs `KARTA_SSO_AUTHORIZE_URL`, `KARTA_SSO_TOKEN_URL` and `KARTA_SSO_PROFILE_URL`, over HTTPS, and takes the names of the profile's fields in `KARTA_SSO_FIELD_ID`, `_EMAIL`, `_EMAIL_VERIFIED` and `_NAME`; `KARTA_SSO_PKCE=false` is for a provider that refuses PKCE. `github` needs nothing else. Setting one that does not go with the type stops the start. Optional: `KARTA_SSO_NAME` (the button), `KARTA_SSO_SCOPES` (not with `github`), `KARTA_SSO_TRUST_EMAIL` (take addresses the provider doesn't call verified, for Entra ID; not with `github`), `KARTA_SSO_CREATE_USERS` with `KARTA_SSO_DEFAULT_ROLE` (`publisher`, `editor` or `viewer`) and `KARTA_SSO_NEW_USER_TEAM` (`personal`: each such account gets a team of its own, D-195), and `KARTA_SSO_ROLE_CLAIM`, the claim or profile field that holds the groups (not with `github`), with one or both of two maps, re-read at each sign-in: `KARTA_SSO_ROLE_MAP` (`{"group":"editor"}`: `admin`, `publisher`, `editor` or `viewer`, the first match winning) and `KARTA_SSO_TEAM_MAP` (`{"group":"Team name"}`, every match counting; it adds and removes people only in the teams it names). `karta-app` does not start with another role name, or with `admin` as the default role. `karta-app` reaches the provider's discovery, JWKS, token and profile endpoints itself (`github.com` and `api.github.com`); the browser reaches its sign-in page. Password sign-in stays, so a provider outage never locks the first admin out. When someone leaves, disable them in Karta too: removing them only at the provider leaves their API keys and open sessions working. `.env.example` has examples for Keycloak, Entra ID and Google.
- **Client address and rate limits** (D-121): `KARTA_TRUST_PROXY=true` takes the client address from the last `X-Forwarded-For` entry; the app block sets it because Caddy, or a proxy of your own, is in front. Set it to `false` when `karta-app` is reached directly, also with `deploy/compose.app.yaml` and a `KARTA_BIND_ADDRESS` that is public: otherwise clients choose the address they are counted by. An IPv6 address counts by its /64 (D-223). Sign-in, the other auth endpoints and forgot password are limited per address, in memory, per replica.
- **Remote layers and the proxy** (D-091 to D-094): `KARTA_SECRETS_KEY` (32 bytes, base64) encrypts proxy secrets; without it, no secret can be saved. `.env.example` has it as a `change-me` value, which `scripts/fill-secrets.sh` replaces with a key; the example itself counts as no key on this machine, and stops the start on a public address like the other examples (D-223). To rotate it, move the old key to `KARTA_SECRETS_PREVIOUS_KEY`, set a new one, then save each secret again. The proxy refuses internal addresses unless the operator lists host names or CIDR ranges in `KARTA_PROXY_ALLOW_PRIVATE`; cloud metadata addresses stay refused. `KARTA_PROXY_TIMEOUT_MS`, `KARTA_PROXY_MAX_BYTES`, `KARTA_PROXY_MAX_IN_FLIGHT`, `KARTA_PROXY_QUEUE` and `KARTA_PROXY_QUEUE_TIMEOUT_MS` set its limits (10 s, 8 MiB, 16 per host, 64 waiting for at most 2 s).
- **Scheduled refresh** (D-176): `karta-app` downloads the files itself, so it needs a way out to their addresses. `KARTA_SCHEDULE_TIMEOUT_MS` (30 minutes by default) is the longest a download may take, and `KARTA_UPLOAD_MAX_BYTES` the largest file. A header's value needs `KARTA_SECRETS_KEY`, and an address on a private network needs its host in `KARTA_PROXY_ALLOW_PRIVATE`. Of the files it loaded, the present one and the one before are kept. Only replicas with the role `background` (or `all`) download, so only they need that way out.
- **Storage per person** (D-196): `KARTA_USER_STORAGE_MAX_BYTES`, unset by default (no limit; empty counts as unset). One number for everyone; admins have none. It counts the files people uploaded, those their schedules fetched, the photos and PDFs they added, and the tables of the layers made for them from other layers (D-253). It is a guard, not an exact limit on the disk: other tables, tiles, exports, the smaller versions of photos, and a thumbnail of at most 512 KB for each layer and map come on top. The object store must honour signed headers (`Content-Length`), or people could send larger files than they announced. As a rough guide, not a measurement, plan for 3 to 5 times what the files may take, and more where people upload zipped or compact files. Every replica needs the same value, also those with the role `background`, which fetch the schedules' files; the Compose files pass it to both.
- **Storage of the whole installation** (D-263): `KARTA_STORAGE_MAX_BYTES`, unset by default (no limit; empty counts as unset). It counts the same files as the limit per person, of everyone together, admins too, and the files of people who were deleted. Both hold where both are set. Over it, every new file is refused with `409 installation_storage_limit`; nothing is deleted. Tables, tiles and exports come on top, as above. `/api/metrics` says what is used, the size of the database and an estimate of what the bucket holds. Only `karta-app` reads it.
- **Files that no layer uses** (D-258): `KARTA_UNUSED_UPLOAD_DAYS`, unset or 0 by default (kept for ever; empty counts as unset). With a number, the replica with the role `background` deletes an uploaded file once no layer and no job has used it for so many days: the file of a deleted layer, one whose load failed, an earlier file of replaced data. Only `karta-app` reads it. An earlier file of replaced data goes after `KARTA_BUILD_GRACE_PERIOD` (24 hours), the worker's setting for replaced builds, which `karta-app` reads too; the app block passes it.
- **Loads per person** (D-223): the worker loads `KARTA_USER_LOAD_CONCURRENCY` (4) files of one person at once, vector files and rasters each, and `karta-app` takes no more than `KARTA_USER_UNFINISHED_LOADS` (100) that wait or load. Both count for admins too.
- **Layers made from other layers** (D-253): `KARTA_RECIPE_MAX_FEATURES` (1,000,000), the most features there may be after any step of a recipe, `KARTA_RECIPE_TIMEOUT_SECONDS` (900), the time limit of one run, and `KARTA_RECIPE_MAX_BYTES` (10 GiB), the most that one table of a run may hold while it is written; a person's own storage limit counts too where it is lower. `KARTA_RECIPE_MAX_PIXELS` (250,000,000) is the most cells that a raster in a recipe may have, also after it is laid out evenly on the ground for a slope (D-261); contours as areas take two fifths of it, since two such runs at once must fit in the worker's 3 GB. Worker only.
- **Custom tools** (D-260): `KARTA_TOOLS` names each with its address, `name=http://host:port` with commas between; unset, there are none. **Every worker needs the same value:** one without it empties the list of tools and stops the recipes it runs that need one. `KARTA_TOOL_MAX_BYTES` (2 GiB) is the largest file to a tool and from one. Worker only. See [Custom tools](#custom-tools).
- **Attachments** (D-186): `KARTA_ATTACHMENT_MAX_BYTES` (20 MiB by default, at most 200 MiB) and `KARTA_ATTACHMENTS_PER_FEATURE` (20, at most 200). `karta-app` and `karta-worker` must have the same: the worker holds the files of a zip to them (D-190). The Compose files pass both to each. A zip of photos may be as large as any upload (`KARTA_UPLOAD_MAX_BYTES`).
- **Metrics** (D-183): `KARTA_METRICS_TOKEN` (16 characters or more) turns on `GET /api/metrics` for Prometheus on every replica; empty or unset, the route doesn't exist. See [Monitor](../operations.md#monitor).
- **Release version** (D-110): the root `package.json` `version`. The image copies that file; `GET /api/health` and the OpenAPI documents report it.
- The admin SPA answers a missing file with 404, never with its `index.html`. Vite's hashed `/assets/*` files are cached for a year; `index.html` is revalidated on every load, so a deploy reaches browsers at once.

- **Backup, restore and upgrade**: [`docs/operations.md`](../operations.md) (D-130, D-131). `scripts/backup.sh` and `scripts/restore.sh` handle the bundled PostgreSQL and RustFS (and a provider's S3); a PostgreSQL someone else runs is backed up with their tools. CI runs the round trip after the smoke test, with the deploy bundle's scripts.

## Option A, split: services elsewhere

The same images, with some parts on other machines or from a provider (D-144). Set `COMPOSE_FILE` and the addresses in `.env` on each machine; each machine's `.env` holds the same passwords and secrets.

| Shape | `COMPOSE_FILE` on the Karta machine | Elsewhere |
|---|---|---|
| A provider's S3, the rest here | `deploy/compose.external-s3.yaml` | The provider's S3 |
| Managed PostgreSQL and S3 | `deploy/compose.full.yaml:deploy/compose.hatchet.yaml` | The provider's PostgreSQL (with `HATCHET_DATABASE_URL` for Hatchet Lite's database) and S3 |
| Managed PostgreSQL and S3, Hatchet Cloud | `deploy/compose.full.yaml` | The same, and Hatchet Cloud |
| Managed PostgreSQL, bundled storage | `deploy/compose.full.yaml:deploy/compose.hatchet.yaml:deploy/compose.storage.yaml` | The provider's PostgreSQL; `KARTA_CADDY_STORAGE=on` |
| Backing services on their own machine | `deploy/compose.full.yaml` | `deploy/compose.utils.yaml:deploy/compose.hatchet.yaml`, with `KARTA_BIND_ADDRESS` on the private network |
| More workers | `deploy/compose.yaml` (or any of the above) | `deploy/compose.worker.yaml` on each worker machine, `--scale karta-worker=N` for more per machine |
| Background work apart from requests | `deploy/compose.yaml:deploy/compose.background.yaml` (or any of the above with it), with `KARTA_SERVER_ROLE=api,tiles` | Or `deploy/compose.background.yaml` on another machine |
| Your own proxy instead of Caddy | `deploy/compose.worker.yaml:deploy/compose.app.yaml` (plus the services) | Your proxy, in front of `KARTA_APP_PORT` and of the storage |

**Replicas for requests, and for background work** (D-185). By default, one `karta-app` does everything (`KARTA_SERVER_ROLE=all`), and one machine needs no more. With several replicas, split them: one that answers requests can then be stopped or added at any time, because no download runs in it.

1. In `.env`, set `KARTA_SERVER_ROLE=api,tiles` and add `deploy/compose.background.yaml` to `COMPOSE_FILE`. The `karta-background` service sets its own role.
2. `docker compose up -d`. For two `karta-app` behind the bundled Caddy, see [Run two app replicas](../operations.md#run-two-app-replicas-with-compose). Behind a proxy of your own, give them a range of ports (`KARTA_APP_PORT=3000-3001`) and start them with `--scale karta-app=2`. For a second `karta-background`: `--scale karta-background=2`.

- **At least one replica must have the role `background`** (or `all`). Without one, schedules, webhooks and clean-up stand still, and admins see a warning in the panel.
- Two are enough. When one stops, the other takes over its downloads, which start again from the beginning.
- `karta-background` doesn't migrate the database: `karta-app` does. In an upgrade, start `karta-app` first.
- It needs the same `.env` as `karta-app`: PostgreSQL, S3, Hatchet and the secrets. It publishes no port. Its health is on `/api/health` inside the container.
- `karta-worker` is something else: the Python worker, which loads files and builds tiles. Every setup needs that one too.

**A PostgreSQL someone else runs** needs PostGIS available, and either:

- kartaCMS's roles and databases, as the bundled image makes them: `KARTA_DB_ADMIN_URL=postgresql://admin:…@host:5432/postgres?sslmode=require scripts/db-setup.sh` runs `deploy/postgres/setup.sql` with the passwords from `.env`, as a role that may create roles and databases (the provider's admin). It changes nothing that exists, so it can run again. `--no-hatchet` leaves out Hatchet Lite's database. Then set the three URLs (and `HATCHET_DATABASE_URL`), with `?sslmode=require` for a managed server; or
- one URL in `KARTA_DATABASE_URL` alone, whose role may create the `karta` and `karta_data` schemas (D-050).

`sslmode=require` encrypts, and doesn't check who signed the server's certificate, as in PostgreSQL's own tools. `verify-full` checks it, where a public authority signed it. Amazon RDS signs its own, so it takes `require` (D-272).

**A small managed server allows few connections:** an Amazon RDS `db.t4g.micro` some 80. Set `HATCHET_DB_MAX_CONNECTIONS=15` there, or use Hatchet Cloud. It works, and is slow with Hatchet Lite's data on it: take a larger size for real use. The number counts for each of Hatchet's pools: with 15 it opens some 44. With Hatchet's own 50, such a server didn't answer karta-app in time.

**Several instances on one PostgreSQL server** (D-209): for each, `scripts/db-setup.sh --instance NAME`, with that instance's `.env`.

- It makes the database `NAME` and the logins `NAME_owner`, `NAME_app` and `NAME_worker`. Set the three URLs to them. `karta_app` and `karta_worker` become groups that hold the rights and can't log in.
- **Never grant CONNECT on a database to `karta_app` or `karta_worker`:** that would open it to every instance. On your own server, repeat the separation in `pg_hba.conf`, one line for each database and its logins.
- **Limit the memory of each PostgreSQL process** where you run the server yourself (D-253). A recipe that merges many crossing shapes can otherwise get a process killed for lack of memory, and PostgreSQL then restarts all connections. With systemd: `LimitAS=` in a drop-in of the PostgreSQL unit, for example 40% of the machine's memory and at least `shared_buffers` plus 400 MB; in a container, `ulimit -v` in front of `postgres`, as `deploy/postgres/start.sh` does. Also keep the kernel from promising memory it doesn't have (`vm.overcommit_memory=2`), as PostgreSQL's own manual advises. A managed PostgreSQL usually gives no such setting: ask the provider, or keep `KARTA_RECIPE_MAX_FEATURES` low.
- PostgreSQL lets every login connect to databases such as `postgres` unless you `REVOKE CONNECT ... FROM PUBLIC`, and see the names of all databases and roles. Use neutral names, not your clients'.
- Give each instance its own Hatchet tenant: they are not separated inside one ([below](#several-instances-on-one-hatchet-lite)). For storage, give each its own bucket, or its own prefix and [its own keys](../operations.md#keys-at-a-provider) in a shared one (D-221). `two-instances.sh` checks the databases, `storage-keys.sh` the keys, `two-tenants.sh` the tenants.
- Not on a server with a single install; the script refuses.
- Connections: an instance needs up to `KARTA_DB_POOL_MAX` + 3 for each `karta-app`, and some for each running task of the worker. PostgreSQL allows 100 in all by default (`max_connections`). In a replica that serves tiles, up to seven in ten of the pool are for what visitors ask for, with a queue in front, and the rest is for sign-in, the panel and the jobs (D-223). `--connection-limit N` holds the app and the worker to N each, `KARTA_WORKER_SLOTS` limits the tasks, and `KARTA_APP_MEMORY` and `KARTA_WORKER_MEMORY` the containers (D-210).
- `scripts/backup.sh` doesn't know instances: dump each database with `pg_dump`. To restore one on another server, run `db-setup.sh --instance` there first, for the roles.
- `scripts/db-setup.sh --remove-instance NAME` drops one instance's database and logins, and leaves the groups and every other instance (D-255): see [Remove an instance from a shared PostgreSQL server](../operations.md#remove-an-instance-from-a-shared-postgresql-server).

<a id="several-instances-on-one-hatchet-lite"></a>
**Several instances on one Hatchet Lite** (D-256): for each, `deploy/hatchet/create-token.sh --tenant NAME`, run where Hatchet Lite runs, with its `.env`.

- It finds the tenant `NAME` or makes it, and prints a token for it. `--env-file PATH` writes the token into the instance's `.env` instead. The name follows the rule of `db-setup.sh --instance`, so one name serves both. Without `--tenant` the script works as before: a token of the default tenant, for a single install.
- **A token reaches its own tenant only:** its runs, schedules and workers. Requests to another tenant are refused. **Hatchet's admin sign-in sees every tenant,** in the dashboard and in the API: `HATCHET_ADMIN_PASSWORD` is the secret of them all.
- The script signs in as that admin, with the email and password that the running container has from `.env`. `hatchet-admin` makes tokens but no tenants, and a token can't make one.
- **Hatchet Lite speaks no TLS.** An instance on another machine needs a private network to it, and the three addresses: `HATCHET_CLIENT_HOST_PORT` (gRPC, port 7077), `HATCHET_CLIENT_SERVER_URL` (port 8888) and `HATCHET_CLIENT_TLS_STRATEGY=none`. Bind Hatchet's ports to the private address with `KARTA_BIND_ADDRESS`.
- **No tenant has limits of its own** unless Hatchet's `SERVER_ENFORCE_LIMITS` is set: one instance's jobs can fill the queue and the database for all. The block doesn't set it. `KARTA_WORKER_SLOTS` limits what one instance runs at once.
- Hatchet Lite held 25 to 62 connections to its database in our tests, with three tenants as with fifty. Count them in PostgreSQL's `max_connections` beside those of the instances. With two idle instances connected it took about 85 MB of memory.
- **At rest, Hatchet Lite goes on asking its database for work,** about 49 transactions a second with one instance. The block makes it ask less often than Hatchet's own settings do (D-275). Hatchet copies its settings into the `hatchet-config` volume: to undo one, write its default in the block. Deleting the line changes nothing.
- **To remove a tenant:** stop the instance, then `deploy/hatchet/create-token.sh --remove-tenant NAME`. It asks for the name; without a terminal, pass `--confirm NAME`. It revokes the tenant's tokens and marks the tenant as deleted in Hatchet's database. Hatchet refuses the tokens within a few minutes. The tenant's runs stay in the database until Hatchet's retention drops them (7 days in the block). The name is then free. Nothing brings a removed tenant back. The instance's database goes with `scripts/db-setup.sh --remove-instance NAME` ([Remove an instance](../operations.md#remove-an-instance-from-a-shared-postgresql-server)).
- **What the tooling can't do:** Hatchet has no removal of a tenant at this version, by command or by API. The script runs Hatchet's own statement for it in Hatchet's database. Nothing renames a tenant, moves one to another Hatchet, or lists them: the dashboard shows them to the admin.

`KARTA_LISTEN_DATABASE_URL` must reach PostgreSQL directly when the other URLs go through a transaction-mode pooler. Without it, no notification arrives: webhooks, for example, are then sent up to a minute late (D-274).

**A provider's S3:** `KARTA_STORAGE_ENDPOINT`, the bucket, region and keys, and `KARTA_PUBLIC_STORAGE_URL` set to the address browsers use (for AWS, `https://s3.<region>.amazonaws.com`, the same as the endpoint). Leave the bucket out of it: Karta always puts the bucket after the host (D-271). The bucket needs CORS rules for the public app URL: set them in the provider's console, or run `scripts/storage-setup.sh`, which does `rustfs-init`'s work against `KARTA_STORAGE_ENDPOINT` (`AWS_ACCESS_KEY_ID` and `AWS_SECRET_ACCESS_KEY` in the environment replace `.env`'s key for this one run). [Storage keys](../operations.md#storage-keys) has the policies for a key for each part, and what R2 can do.

**Hatchet elsewhere:** `HATCHET_CLIENT_TOKEN` from its dashboard, `HATCHET_CLIENT_HOST_PORT` and `HATCHET_CLIENT_SERVER_URL` as its token names them, and `HATCHET_CLIENT_TLS_STRATEGY=tls`. For Hatchet Lite on another machine, `create-token.sh` runs there, and the token goes into each `.env`. Several instances on it get [a tenant each](#several-instances-on-one-hatchet-lite).

CI checks every preset and the combinations above with `docker compose config`, in the repository and in a deploy bundle (every mounted file present, nothing built in the bundle), and runs the smoke test against a split stack from the bundle: Hatchet Lite and RustFS in one Compose project, a plain PostgreSQL set up by `scripts/db-setup.sh`, and `deploy/compose.full.yaml` in another project, joined only by addresses in the environment. Before that, it runs two replicas for requests and two for background work (`scripts/smoke/background-failover.py`): it stops the one that downloads a schedule's file in the middle, and checks that the run ends once, that the data is loaded once, and that requests are answered all along, also without any background replica. It then stops one of those for requests, with an event stream open, and checks the same.

### Custom tools

For custom tools (D-260). `deploy/compose.tool-example.yaml` is a template (D-268): a copy with the tool's name in place of `example` is added in `COMPOSE_FILE` to a preset that runs `karta-worker`. It takes the tool's image from `KARTA_TOOL_<NAME>_IMAGE`, which has no default, and sets `KARTA_TOOLS` for this one tool. `KARTA_TOOL_<NAME>_MEMORY` (1g) and `KARTA_TOOL_<NAME>_RUNS` (1) are its limits. A tool from elsewhere, such as karta-energy, brings a file of its own.

- Each tool shares a network with the worker only, named after the tool, so that tools can't reach each other. It is `internal`, in Docker's isolated gateway mode, so the tool reaches neither the internet nor a port of the machine. That needs Docker 28.
- **The tool fetches the files of a run from the worker** (D-266), at a free port of the worker's address in that network, open for that run only. So a tool must reach the worker at the address that the worker's request comes from. In one Docker network, or one Kubernetes cluster without network policies between them, it does.
- The container is read-only, without capabilities or new privileges, with at most 256 processes. It writes to a volume at `/tmp`. **Docker sets no limit on that volume, so a tool can fill the disk.**
- The name must be the one in the tool's manifest. With several, `.env` must have `KARTA_TOOLS` with all of them, since each file knows only its own.
- A worker on another machine needs the tool beside it there: the connection is plain HTTP without a password, and goes both ways.
- It doesn't combine with `compose.dev.yaml`, whose worker has another name.
- CI checks for every service whose name starts with `tool-` that it gets no secret, publishes no port, has a memory limit and is in such a network only, with nothing but the worker (`scripts/ci-compose-check.py`).

How to add one: [the operators' guide](https://kartacms.com/docs/operate/custom-tools/).

### Published images

Each version tag (`vX.Y.Z`) publishes two images to GHCR, for linux/amd64 and linux/arm64, through `.github/workflows/release.yml`. The same workflow creates the GitHub Release from the version's section of `CHANGELOG.md`, with the deploy bundle attached.

| Image | Tags |
|---|---|
| `ghcr.io/mikoding9/kartacms/karta-app` | `X.Y.Z`, `X.Y`, `latest` |
| `ghcr.io/mikoding9/kartacms/karta-worker` | the `prod` target, with the same tags |

- `latest` is the newest release that isn't a pre-release. Compose pulls `KARTA_VERSION`, `latest` when unset; production should set one exact version, as the deploy bundle does.
- The workflow refuses a tag that doesn't match `package.json`'s `version` or has no section in `CHANGELOG.md`. It runs the worker's tool check on both architectures before tagging anything.
- The packages must be public for an anonymous `docker compose pull`.
- To release: set `version` in `package.json`, move the *Unreleased* lines of `CHANGELOG.md` into a section for the version, commit, then push an annotated tag `vX.Y.Z`. To repeat a release that failed, repeat the failed jobs, within 7 days, or run the workflow by hand on the tag (`gh workflow run release.yml --ref vX.Y.Z`). It refuses to move an image tag that is published to other images, and leaves a published bundle as it is.
- Run by hand on a branch, the workflow is a dry run: it builds the images and the bundle, checks the tools and lists the contents, and publishes and signs nothing. Do one after changing the workflow or a Dockerfile.
- The images and the bundle are signed, and each image has a signed list of its contents (D-222): [how to check them](../operations.md#check-a-release-before-running-it).
- After a release, empty the list in `apps/karta-app/server/openapi/breaking.md` (D-220): it names the breaks since the last release, and CI fails on `main` until those lines are gone.

## Local development

Plain HTTP on localhost.

| What you start | What runs | Use |
|---|---|---|
| `deploy/compose.dev.yaml` (the default in `.env.example`) | The dependencies and `karta-worker-dev` | Daily development. The `karta-app` dev servers (Hono and Vite) run on the host, and Vite's dev proxy forwards `/api`, `/ogc` and `/pub`. |
| `deploy/compose.yaml` with localhost public URLs | The dependencies, `karta-app` and `karta-worker` built from the checkout, and Caddy serving `http://app.localhost` and `http://storage.localhost` | A production-like check before a release. Stop `karta-worker-dev` first. |

Details:

- Published ports bind to `127.0.0.1` by default; Docker's published ports bypass host firewalls.
- The worker runs in its container in development too, so GDAL and tippecanoe never need installing on the host.
- In development the browser reaches RustFS directly on its own port. Do not put storage behind Vite's proxy: a signed URL includes the host in its signature.
- `.env` holds what the containers see. The dev servers, the tests and `db:migrate` on the host read `.env`, then `.env.dev` (from `.env.dev.example`), which holds the addresses as the host sees them (`127.0.0.1`, `localhost:7077`) and the test admin URL.
- Development and production differ in `.env` (`COMPOSE_FILE`, the two public URLs and the bind address).
- Images must run on arm64 (Apple Silicon) as well as amd64.

## Database roles

kartaCMS never needs superuser at runtime (D-047).

| Role | Used by | Rights |
|---|---|---|
| `karta_owner` | The migration step only | CREATE on the `karta` database; owns the `karta` and `karta_data` schemas; runs migrations |
| `karta_app` | `karta-app` | Read/write on tables in `karta`, no DDL, SELECT on registered user tables |
| `karta_worker` | `karta-worker` | Read/write on `jobs`, `builds`, `exports`, `tile_cache`; INSERT and UPDATE on `layers`, `styles`, `uploads`; SELECT, INSERT and DELETE on `permissions`, insert only for the team of an upload on the layers it creates (D-169); SELECT on `teams.id`; SELECT on registered user tables; DDL only in `karta_data` (D-049) |
| `hatchet` | Hatchet Lite | Its own database; no access to `karta` |

- kartaCMS takes a database URL for the app, and optional separate URLs for migrations and for the worker, which default to the first.
- The bundled PostgreSQL creates and uses the separate roles, with `deploy/postgres/setup.sql`; `scripts/db-setup.sh` runs the same file on a PostgreSQL someone else runs. Someone who brings one PostgreSQL URL can run everything on it, provided that role may create the `karta` and `karta_data` schemas.
- Settings and grants follow one code path whichever setup is used (D-050):
  - `statement_timeout` is set on each connection from configuration, never with `ALTER ROLE`;
  - grants to the named roles in migrations run only if the role exists;
  - the worker grants SELECT on each table it creates in `karta_data` to `karta_app` if that role exists, and `setup.sql` also sets `ALTER DEFAULT PRIVILEGES` for the same effect.
- With several instances on a server, these names are groups, and each instance has logins of its own (D-209).
- PostGIS must already be enabled. On a database someone else manages, `karta-app` checks for it at start and fails with a clear message.
- The database owner grants USAGE and SELECT on user schemas and tables to `karta_app` and `karta_worker`. kartaCMS cannot grant itself access.
- If the app's database URL points at a transaction-mode pooler, the catalog cache's LISTEN connection must still reach PostgreSQL directly. Live tiles that nobody waits for any more are then drawn to the end, as `karta-app` can't stop a query through a pooler (D-250).

## Option B: Kubernetes (a sketch, not shipped)

- An ingress in front of a `karta-app` deployment with `KARTA_SERVER_ROLE=api,tiles`: two or more replicas without state, which can be scaled by load and moved at any time.
- A second deployment of the same image with `KARTA_SERVER_ROLE=background`: two replicas, no service and no ingress. The default grace period of 30 seconds is plenty: a replica stops within 9 seconds, and hands its downloads back first.
- Probes on `/api/health` for both (`/pub/health` for replicas with `tiles` alone).
- Migrations with one deployment only: `KARTA_MIGRATE_ON_START=false` on the background one.
- `karta-worker` as a deployment scaled by queue length.
- Hatchet Lite, or the full Hatchet chart for high throughput.
- PostgreSQL and object storage outside the cluster as managed services, or an operator and RustFS in the cluster.

## Diagram: deploy/compose.yaml on one machine

```mermaid
flowchart TB
  browser["Browsers and map clients"]
  subgraph machine["One machine, Docker Compose"]
    subgraph karta["Karta: app, worker and Caddy blocks"]
      caddy["Caddy<br/>TLS, two hostnames"]
      app["karta-app"]
      worker["karta-worker"]
    end
    subgraph services["postgres, storage and hatchet blocks, ports on 127.0.0.1"]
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

## Diagram: deploy/compose.dev.yaml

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
