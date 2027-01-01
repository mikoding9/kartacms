---
title: Settings reference
description: "The KARTA_* environment variables you are most likely to need, with their defaults."
---

The settings you are most likely to need, by subject. They are environment variables. With Compose, they are lines in `.env`. After a change, run `docker compose up -d`.

The file `.env.example` that comes with each release has the others too, with comments. Leave out an optional setting rather than leaving it empty.

## Addresses

| Setting | What it is |
|---|---|
| `KARTA_PUBLIC_APP_URL` | The address of Karta, such as `https://maps.example.org`. No path, no slash at the end |
| `KARTA_PUBLIC_STORAGE_URL` | The address where browsers reach the storage, without the bucket. For AWS: `https://s3.REGION.amazonaws.com` |
| `KARTA_STORAGE_CORS_ORIGINS` | Which sites may read the storage from a browser. It must include the address of Karta |
| `KARTA_ACME_EMAIL` | Where Let's Encrypt writes to about certificates. Optional |
| `KARTA_HSTS_SECONDS` | How long browsers use only HTTPS for these addresses after a visit (HSTS). A year by default. `0` turns it off. Only for the included Caddy, and only with `https://` |

## Secrets

| Setting | What it is |
|---|---|
| `KARTA_AUTH_SECRET` | Signs sessions. At least 32 characters. When it changes, everyone signs in again |
| `KARTA_TILE_TOKEN_SECRET` | Signs tile tokens. The same on every replica |
| `KARTA_SECRETS_KEY` | Encrypts the secrets of remote layers, schedules and webhooks. On a new installation, `scripts/fill-secrets.sh` makes it. To make one by hand: `openssl rand -base64 32`. Without it, none of these can be stored |
| `KARTA_SECRETS_PREVIOUS_KEY` | The old key, while you replace it. Save each secret again, then remove this |
| `KARTA_ADMIN_EMAIL`, `KARTA_ADMIN_PASSWORD` | The first admin. Used only while there are no users |
| `KARTA_ADMIN_PASSWORD_TEMPORARY` | `true`: the first admin must choose their own password at their first sign-in, and can do nothing else until then. For when you set Karta up for someone else. Used only when the first admin is created. Default `false` |

## Compose

| Setting | Default | What it is |
|---|---|---|
| `COMPOSE_FILE` | One machine | Which parts run here. See [Install with Docker Compose](/docs/operate/docker-compose/#use-your-own-services) |
| `KARTA_VERSION` | Set by the release | The version of the images. Use one exact version |
| `KARTA_BIND_ADDRESS` | `127.0.0.1` | Where the services listen. Use a private address if another machine must reach them |
| `KARTA_PUBLIC_BIND_ADDRESS` | `0.0.0.0` | Where Caddy listens |
| `KARTA_APP_PORT` | `3000` | The port of `karta-app`, for your own web server |
| `KARTA_SERVER_ROLE` | `all` | What this replica does: `all`, or a list of `api`, `tiles` and `background` |
| `KARTA_TRUST_PROXY` | `false` | Take the visitor's address from the proxy in front. The Compose files turn it on. Set it to `false` if visitors reach `karta-app` without a proxy, for example with a public `KARTA_BIND_ADDRESS` |

## Database

Leave these out to use the included PostgreSQL.

| Setting | What it is |
|---|---|
| `KARTA_DATABASE_URL` | For `karta-app`, as the role `karta_app` |
| `KARTA_MIGRATION_DATABASE_URL` | For changes to Karta's own tables, as `karta_owner` |
| `KARTA_WORKER_DATABASE_URL` | For the worker, as `karta_worker` |
| `KARTA_LISTEN_DATABASE_URL` | A direct address, if the first one goes through a pooler in transaction mode |
| `KARTA_DB_STATEMENT_TIMEOUT` | The longest a query may take. `30s` by default |
| `KARTA_PUBLIC_QUERY_TIMEOUT_SECONDS` | How long a query for a visitor may take, for tiles, features and search, and how long it may wait for its turn, 1 to 300 seconds. 15 by default |
| `KARTA_TOTALS_TIMEOUT_SECONDS` | How long a number or a chart on a map's page may take to work out, 1 to 60 seconds. 3 by default |

Add `?sslmode=require` for a managed server, such as Amazon RDS. It encrypts the connection, and doesn't check the server's certificate. `sslmode=verify-full` checks it too, if a public authority signed it. One address in `KARTA_DATABASE_URL` is enough if its role may create Karta's schemas.

## Storage

| Setting | What it is |
|---|---|
| `KARTA_STORAGE_ENDPOINT` | The address of your S3 service. Leave it out for the included RustFS |
| `KARTA_STORAGE_BUCKET`, `KARTA_STORAGE_REGION` | The bucket and its region |
| `KARTA_STORAGE_PREFIX` | The folder in the bucket for all of Karta's files |
| `KARTA_STORAGE_ACCESS_KEY`, `KARTA_STORAGE_SECRET_KEY` | The key of `karta-app`. Alone, it is used for everything |
| `KARTA_WORKER_STORAGE_ACCESS_KEY`, `KARTA_WORKER_STORAGE_SECRET_KEY` | A key of its own for the worker. Optional |
| `KARTA_BACKUP_STORAGE_ACCESS_KEY`, `KARTA_BACKUP_STORAGE_SECRET_KEY` | A key of its own for the backup scripts. Optional |
| `KARTA_STORAGE_ADMIN_ACCESS_KEY`, `KARTA_STORAGE_ADMIN_SECRET_KEY` | The main key of the included RustFS. Only the set-up uses it |

See [Storage keys](/docs/operate/docker-compose/#storage-keys) for what each key may do.

## Hatchet

| Setting | What it is |
|---|---|
| `HATCHET_CLIENT_TOKEN` | The access token. `create-token.sh` fills it in for the included Hatchet Lite, for 5 years |
| `HATCHET_ALLOW_SIGNUP` | `true` lets people make accounts in the dashboard of the included Hatchet. Off by default |
| `HATCHET_DB_MAX_CONNECTIONS` | How many connections to its database the included Hatchet may open in each of its groups. 50 by default. Use 15, which makes about 44 in total, if your PostgreSQL allows fewer than 100 |
| `HATCHET_CLIENT_HOST_PORT`, `HATCHET_CLIENT_SERVER_URL`, `HATCHET_CLIENT_TLS_STRATEGY` | Only for a Hatchet elsewhere |

## Uploads and files

| Setting | Default | What it limits |
|---|---|---|
| `KARTA_UPLOAD_MAX_BYTES` | 2 GB | One uploaded file |
| `KARTA_USER_STORAGE_MAX_BYTES` | No limit | What each person may store: uploads, files their schedules fetch, photos and PDFs, and the tables of layers they make from other layers. Admins have no limit |
| `KARTA_STORAGE_MAX_BYTES` | No limit | What the whole installation may store: the same files, of everyone together, admins too. Tables, tiles and exports made from them do not count. Over it, new files are refused until some are deleted |
| `KARTA_UNUSED_UPLOAD_DAYS` | Kept for ever | Days an uploaded file that no layer uses is kept: the file of a deleted layer, or one whose load failed. Counted from when it was last used. An earlier file of a layer that is still there is not one of them |
| `KARTA_USER_UNFINISHED_LOADS` | 100 | Files of one person that can wait to be loaded or be loading |
| `KARTA_USER_LOAD_CONCURRENCY` | 4 | Files of one person that load at once, vector files and rasters each. The others wait their turn |
| `KARTA_ATTACHMENT_MAX_BYTES` | 20 MB | One photo or PDF. At most 200 MB |
| `KARTA_ATTACHMENTS_PER_FEATURE` | 20 | Photos and PDFs on one feature |
| `KARTA_RASTER_MAX_PIXELS` | 2.5 billion | The size of a raster |
| `KARTA_WORKER_MEMORY` | `3g` | The memory of the worker's container. A job that needs more fails. Raise it on a larger server for large rasters and layers; `0` is no limit |
| `KARTA_INGEST_TIMEOUT_SECONDS` | 7200 | Loading one file |
| `KARTA_BUILD_TIMEOUT_SECONDS` | 7200 | Building one published layer or raster |
| `KARTA_SCHEDULE_TIMEOUT_MS` | 30 minutes | One download of a layer that reloads by itself |
| `KARTA_RECIPE_MAX_FEATURES` | 1,000,000 | The features in each layer that a [recipe](/docs/guides/make-a-layer-from-other-layers/) reads, and after each of its steps |
| `KARTA_RECIPE_TIMEOUT_SECONDS` | 900 | One run of a recipe |
| `KARTA_RECIPE_MAX_BYTES` | 10 GiB | What the result of a recipe may take in the database |
| `KARTA_RECIPE_MAX_PIXELS` | 250 million | The cells of a raster that a recipe reads. Areas between values take more memory, so their limit is two fifths of this: 100 million |
| `KARTA_POSTGRES_PROCESS_MEMORY` | Two fifths of its memory | The memory of one process of the included PostgreSQL. A query that needs more fails, and the others go on. `0` is no limit |

The limit for each person counts the original files, and the tables of layers made from other layers. Other tables, tiles and exports come on top. As a rough guide, plan for 3 to 5 times as much disk space.

## Custom tools

These can still change before version 1.0. [Add a custom tool](/docs/operate/custom-tools/) explains them.

| Setting | Default | What it is |
|---|---|---|
| `KARTA_TOOLS` | None | The name and address of each tool, with commas between: `measure-area=http://tool-measure-area:8080`. The same for every worker |
| `KARTA_TOOL_MAX_BYTES` | 2 GiB | The largest file that a tool gets or gives |
| `KARTA_TOOL_<NAME>_IMAGE` | None | The image of a tool, with its name in capitals: `KARTA_TOOL_MEASURE_AREA_IMAGE`. For Compose files made from Karta's template |
| `KARTA_TOOL_<NAME>_MEMORY` | `1g` | The memory of this tool's container |
| `KARTA_TOOL_<NAME>_RUNS` | 1 | How many of its runs may go on at once |

## Exports

| Setting | Default | What it is |
|---|---|---|
| `KARTA_EXPORT_TTL_HOURS` | 168 | How long a file is kept |
| `KARTA_EXPORT_MAX_FEATURES` | 1,000,000 | The most features in one file |
| `KARTA_EXPORT_MAX_BYTES` | 2 GB | The largest file |
| `KARTA_EXPORT_CONCURRENCY` | 2 | How many run at once |

## How long things are kept

| Setting | Default | What it is |
|---|---|---|
| `KARTA_EDIT_HISTORY_DAYS` | 365 | The history of feature edits. `0` keeps it forever |
| `KARTA_AUDIT_RETENTION_DAYS` | 365 | The audit log. `0` keeps it forever |
| `KARTA_BUILD_GRACE_PERIOD` | `24h` | How long the file of a replaced build stays, and an earlier file of replaced data that is older than the one before |

## Outbound requests

Karta refuses to connect to private and internal addresses, so that nobody can use it to look around your network.

| Setting | What it is |
|---|---|
| `KARTA_PROXY_ALLOW_PRIVATE` | Hosts that remote layers, schedules and webhooks may reach anyway: names and address ranges, separated by commas, such as `geoserver.internal,10.20.0.0/16` |
| `KARTA_OUTBOUND_ALLOW_PRIVATE` | Allows private addresses for basemap styles. For local setups |
| `KARTA_PROXY_TIMEOUT_MS`, `KARTA_PROXY_MAX_BYTES` | The limits for one proxied tile: 10 seconds and 8 MB |

## Maps and the APIs

| Setting | What it is |
|---|---|
| `KARTA_GEOCODER_URL` | Turns on place search in the map viewer. The address of a geocoder with `{query}` in it. Check its rules of use |
| `KARTA_FEATURES_EXTRA_CRS` | More coordinate systems for the OGC API and exports, as EPSG codes, such as `2154,25832` |
| `KARTA_FEATURES_MAX_LIMIT` | The largest page of features. 10,000 by default |
| `KARTA_TILE_TOKEN_TTL_SECONDS` | How long a tile token works. 300 by default |
| `KARTA_SIGNED_URL_TTL_SECONDS` | How long an address to a published file works. 300 by default |

## Other pages

- [Email](/docs/operate/email/): `KARTA_SMTP_URL`, `KARTA_MAIL_FROM`
- [Single sign-on](/docs/operate/single-sign-on/): `KARTA_SSO_*`
- [Monitoring](/docs/operate/monitoring/): `KARTA_METRICS_TOKEN`
