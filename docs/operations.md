# Operations: backup, restore, upgrade and monitoring

This page is for whoever runs kartaCMS with Compose ([deployment option A](architecture/05-deployment.md#option-a-one-machine-docker-compose-production), `deploy/compose.yaml`, from a checkout or a release's deploy bundle, or a [split setup](architecture/05-deployment.md#option-a-split-services-elsewhere)). Run every command from the directory that holds the Compose files and `.env`; `COMPOSE_FILE` in `.env` says which services run there. The scripts back up and restore the bundled PostgreSQL, and storage wherever it is; a PostgreSQL someone else runs is backed up with their tools (below). Decisions D-130 and D-131 explain the reasoning.

## Check a release before running it

From 0.9.0 on, the workflow that builds a release also signs a statement for each image and for the deploy bundle: which repository, commit and workflow run it comes from. It signs a list of what is in each image too (an SBOM). Decision D-222 explains the reasoning.

You need the [GitHub CLI](https://cli.github.com), 2.49 or newer, signed in with any account (`gh auth login`). Put in the version you want. An answer without an error means that it is right.

```sh
version=X.Y.Z
repo=mikoding9/kartacms

# The bundle, before you unpack it
curl -LO "https://github.com/$repo/releases/download/v$version/kartacms-deploy-$version.tar.gz"
gh attestation verify "kartacms-deploy-$version.tar.gz" --repo "$repo" \
  --signer-workflow "$repo/.github/workflows/release.yml" --source-ref "refs/tags/v$version"

# The images
for image in karta-app karta-worker; do
  gh attestation verify "oci://ghcr.io/$repo/$image:$version" --repo "$repo" \
    --signer-workflow "$repo/.github/workflows/release.yml" --source-ref "refs/tags/v$version"
done
```

- **Run what you checked.** A tag can be moved after the check, a digest can't. `docker buildx imagetools inspect ghcr.io/mikoding9/kartacms/karta-app:X.Y.Z` prints the digest; put it in `.env` as `KARTA_APP_IMAGE=ghcr.io/mikoding9/kartacms/karta-app:X.Y.Z@sha256:…`, and the same for `KARTA_WORKER_IMAGE`. Change them at each upgrade: `KARTA_VERSION` no longer chooses the image then.
- **What is in an image:** add `--predicate-type https://spdx.dev/Document/v2.3 --format json --jq '.[].verificationResult.statement.predicate'` to the image's command. It prints two lists in the SPDX format, for amd64 and arm64, which scanners such as Grype and Trivy read.
- **Without a GitHub account,** [cosign](https://docs.sigstore.dev/cosign/) 3 checks the images, because the statements are in the registry too:

  ```sh
  cosign verify-attestation --type slsaprovenance1 \
    --certificate-oidc-issuer https://token.actions.githubusercontent.com \
    --certificate-identity "https://github.com/mikoding9/kartacms/.github/workflows/release.yml@refs/tags/vX.Y.Z" \
    ghcr.io/mikoding9/kartacms/karta-app:X.Y.Z >/dev/null
  ```

**What it proves:** kartaCMS's release workflow made this file or image on GitHub, from the commit that the tag named then, and nobody has changed it since.

**What it doesn't prove:**

- That the code is good, or free of vulnerabilities. Someone who can change the repository can also release from it.
- Anything about what the build downloaded. The base images, the lockfiles and tippecanoe are pinned; the packages of the operating system are those of the day.
- Anything about the other images of the Compose files (PostgreSQL, RustFS, Hatchet, Caddy). They are pinned by digest there, so they are the ones that kartaCMS was tested with.

The list of contents leaves out what is compiled in without a trace: tippecanoe, spreet, build_pbf_glyphs, and the libraries inside the panel's JavaScript. Their versions are in the Dockerfiles and `pnpm-lock.yaml`.

**Known vulnerabilities:** a weekly scan of `main`, of the latest release and of the images in the Compose files keeps its result in [one issue](https://github.com/mikoding9/kartacms/issues?q=label%3Avulnerability-scan). `docker compose pull` alone brings no fix, since every version is fixed: upgrade to the next release.

## What holds state

| What | Where | Back it up? |
|---|---|---|
| The `karta` database: kartaCMS's catalogue (schema `karta`), the tables loaded from uploads (`karta_data`), and any tables of your own you keep in it | the `postgres-data` volume | **Yes** |
| Every file kartaCMS stores: uploads, published builds, exports, photos and PDFs on features, sprites, fonts, thumbnails | the storage bucket, under `KARTA_STORAGE_PREFIX` (the `rustfs-data` volume with the bundled RustFS) | **Yes** |
| `.env`, above all `KARTA_AUTH_SECRET` and `KARTA_SECRETS_KEY` | the file | **Yes**. Without `KARTA_SECRETS_KEY`, stored proxy secrets can't be decrypted |
| The tile cache (`karta.tile_cache`) | the `karta` database | No: it rebuilds itself, and the backup leaves its rows out |
| The `hatchet` database and `hatchet-config` | Hatchet's queue and keys | No: kartaCMS's `jobs` table is the record, and the worker re-creates its schedules at start. A restore makes a new token |
| Caddy's certificates (`caddy-data`) | | No: Caddy requests new ones |

## Back up

```sh
scripts/backup.sh                # into ./backups/karta-backup-<UTC time>/
scripts/backup.sh --out /mnt/backups
```

The script makes a new directory holding:

- `karta.dump`: the whole `karta` database (`pg_dump -Fc`), without the tile cache's rows;
- `storage/`: every object under the storage prefix, copied with [rclone](https://rclone.org) in a container (the image is pinned in `scripts/backup-lib.sh`), so nothing needs installing;
- `env`: a copy of `.env`, readable only by you;
- `manifest.json`: when, what, and how many objects.

Options:

- `--karta-only` dumps only the `karta` and data schemas. Use it when the database also holds large tables of your own that you back up yourself.
- `--no-env` leaves `.env` out. Keep `KARTA_AUTH_SECRET` and `KARTA_SECRETS_KEY` somewhere safe instead.

**The backup holds secrets** (with `env`) and all your data: store it as you store `.env`, encrypted and off the machine. The script does not upload or rotate backups; copy the directory wherever your backups live, and delete old ones yourself.

It runs while kartaCMS is up. It dumps the database first, then copies storage. kartaCMS never overwrites a file under the same name and deletes a replaced build only after `KARTA_BUILD_GRACE_PERIOD` (24 hours by default), so every file the dump points at is still there while storage is copied. Keep the copy shorter than the grace period.

Schedule it with cron or a systemd timer, for example nightly:

```cron
15 2 * * * cd /srv/kartacms && scripts/backup.sh --out /mnt/backups >>/var/log/karta-backup.log 2>&1
```

**Storage outside Compose:** with an external S3-compatible store, the script copies from `KARTA_STORAGE_ENDPOINT`. Set `KARTA_BACKUP_STORAGE_ENDPOINT` if that address only works from the host. **A database outside Compose** (a provider's, or `compose.utils.yaml` on another machine) is not covered by the scripts, which stop and say so: use the provider's backups, or `pg_dump -Fc --exclude-table-data=karta.tile_cache` and `pg_restore` against it yourself, then copy storage, in the same order.

**Point-in-time recovery:** a nightly dump loses up to a day. For a large or busy deployment, use PostgreSQL's [continuous archiving](https://www.postgresql.org/docs/current/continuous-archiving.html) (WAL archiving) as well, and keep copying storage; kartaCMS does not script it.

## Restore

On a fresh machine, or to roll back on the same one:

1. Get kartaCMS's files at the version the backup was made with (`git checkout vX.Y.Z`, or that release's deploy bundle), and the same `KARTA_VERSION`.
2. Put `.env` in place, or leave it out and let the restore take the one in the backup.
3. Stop kartaCMS, if it runs: `docker compose stop karta-app karta-worker caddy`, and `karta-background` where you have one. Do it on every machine that runs one of them: the restore sees only those in its own Compose setup. One left running would send old webhook messages and start schedules before the files are back.
4. Restore:

   ```sh
   scripts/restore.sh backups/karta-backup-20270101T021500Z
   ```

   It asks you to type `restore` (or pass `--yes`). Then it:
   - starts PostgreSQL and storage;
   - **replaces** the `karta` database with the dump. A `--karta-only` backup replaces only the two schemas, and leaves your own tables as they are;
   - marks jobs that were queued or running at backup time as failed ("Interrupted by a restore. Retry it."), since Hatchet starts without them. Retry them on the Jobs page;
   - copies the files into the storage prefix;
   - starts Hatchet and writes a new `HATCHET_CLIENT_TOKEN` to `.env` (with Hatchet elsewhere, it keeps the token in `.env`).
5. Start kartaCMS: `docker compose up -d`. The worker grants itself what it needs again and re-creates its schedules. Start it from a shell that has not exported `.env`: Compose takes a variable from the shell before `.env`, and would hand out the old token.

The restore refuses:

- while `karta-app`, `karta-background` or a worker runs here;
- when the storage prefix already holds files (`--force` copies over them, adding what is missing);
- when `.env`'s `KARTA_AUTH_SECRET` or `KARTA_SECRETS_KEY` differ from the backup's (`--force` goes on: everyone signs in again, and proxy secrets must be entered again).

Database passwords in `.env` take effect only when the `postgres-data` volume is first created, which a restore onto a fresh machine does. To change one later, change the role's password in PostgreSQL (`ALTER ROLE karta_app PASSWORD '…'`, as the superuser) and in `.env`, then restart.

CI runs this whole round trip on every change: it backs up, removes every volume and `.env`, restores, and checks that a published layer and a public map still serve.

## Upgrade

Upgrades only go forward. There is no downgrade: to go back, restore the backup made before the upgrade, with the old version's files and image tags.

From 0.1.0 there is no upgrade: 0.2.0 rewrote the migrations (D-138), so it starts with a new database and storage prefix.

From 0.3.0, the first start turns roles into teams (D-165), which can't be undone. Single sign-on settings may need a change before that start: see "Upgrading from 0.3.0" in the changelog.

From 0.4.0, rebuild published point layers after the upgrade: see "Upgrading from 0.4.0" in the changelog.

1. Read the version's section of [`CHANGELOG.md`](../CHANGELOG.md), and every section between your version and it.
2. Get the new version's files: `git fetch --tags && git checkout vX.Y.Z`, or [check](#check-a-release-before-running-it) the release's deploy bundle and unpack it over the old one's files (it holds no `.env`, so yours stays). Running containers do not change yet.
3. Back up: `scripts/backup.sh`.
4. Set `KARTA_VERSION` in `.env` to the new version (see [published images](architecture/05-deployment.md#published-images)) and add any new settings the changelog names. The PostgreSQL image comes with the files; a `KARTA_POSTGRES_IMAGE` of your own stays.
5. Pull and start:

   ```sh
   docker compose pull
   docker compose up -d
   ```

   When you build the images yourself, build them first (`docker compose -f deploy/compose.build.yaml build`) and skip the pull.

   `karta-app` applies the database migrations at start, under a lock, before it serves. Watch it with `docker compose logs -f karta-app`.
6. Check: `curl -s https://<app>/api/health` reports the new version, and the panel's Jobs page shows the worker picking up work. `scripts/prod-smoke.sh <app-url> <storage-url>` checks the whole stack; it creates and deletes its own test data.

**A new PostgreSQL major version** (the changelog says so when the PostgreSQL image moves to one) can't start on the old data volume. Upgrade by back-up and restore instead: back up with the old version, stop everything, remove the `postgres-data` volume (`docker compose down`, then `docker volume rm <project>_postgres-data`), take the new version's files, and restore.

## Monitor

`GET /api/health` (`/pub/health` on a replica with the role `tiles` alone) says that a replica is up. For more, `karta-app` reports metrics in Prometheus form (D-183).

1. Set `KARTA_METRICS_TOKEN` in `.env` to a random text of at least 16 characters (`openssl rand -hex 32`) and start `karta-app` again. Without it, `/api/metrics` doesn't exist.
2. Let Prometheus read **each replica by its own address**, not through the load balancer: every replica counts its own requests.

   ```yaml
   scrape_configs:
     - job_name: karta
       metrics_path: /api/metrics
       authorization:
         credentials_file: /etc/prometheus/karta-token   # the token, nothing else
       static_configs:
         - targets: ["karta-app:3000"]
   ```

   The route is also reachable at the public address, with the token. To close it there, refuse `/api/metrics` in your proxy.
3. Try it: `curl -H "Authorization: Bearer <token>" http://127.0.0.1:3000/api/metrics`.

What it reports:

| Metric | What it says |
|---|---|
| `karta_http_requests_total{route,method,status}` | Requests answered. `route` is a pattern such as `/api/layers/:id`, never the address asked for; the panel's pages and files are `/*` |
| `karta_http_request_duration_seconds{route,method}` | Histogram of the time to the start of the answer; a download or a stream goes on after it |
| `karta_tiles_total{source,cache}` | Tiles answered. `source`: `live`, `cached`, `published`, `raster` (an uploaded raster) or `remote` (the proxy). `cache`: `hit`, `miss` or `stale` for cached layers, else `none` |
| `karta_db_pool_connections{state}`, `karta_db_pool_max_connections`, `karta_db_pool_waiting` | The replica's database pool, and queries waiting for a connection |
| `karta_catalog_age_seconds`, `karta_catalog_listening` | How old the catalogue in memory is, and whether changes to it arrive at once. Without requests the age grows, which is harmless. Only on replicas with the role `tiles` or `all` |
| `karta_jobs{type,state}` | Jobs on record. The worker is seen through these |
| `karta_schedules{state}` | Layer schedules: `ok`, `failing`, or `stopped` after ten failures |
| `karta_webhook_messages_waiting` | Webhook messages not delivered yet |
| `karta_background_last_round_timestamp_seconds` | When the background work last ran with Hatchet at hand; written every minute (D-185, D-191). Missing until the first time |
| `karta_metrics_source_up{source}` | 0 when this scrape could not read the jobs, schedules or webhooks; their numbers are then missing |
| `process_*`, `nodejs_*`, `karta_build_info{version,role}` | Memory, CPU, how late the event loop runs, the version and the role |

Jobs, schedules and webhooks come from the database, so every replica that reports them reports the same number: use `max`, not `sum`. Replicas with the role `tiles` alone leave them out. The replicas for background work have no published port: let Prometheus reach them on the Compose network, as `karta-background:3000`. No metric names a layer, a map, a person, an address or a key.

Alerts worth having:

```yaml
groups:
  - name: karta
    rules:
      - alert: KartaDown
        expr: up{job="karta"} == 0
        for: 2m
      - alert: KartaErrors   # more than 5 % of the answers are server errors
        expr: |
          sum(rate(karta_http_requests_total{status=~"5.."}[5m]))
            / sum(rate(karta_http_requests_total[5m])) > 0.05
        for: 10m
      - alert: KartaDatabaseBusy   # requests wait for a connection
        expr: karta_db_pool_waiting > 0
        for: 5m
      - alert: KartaJobsNotStarting   # no worker, or no Hatchet
        expr: sum(max by (type) (karta_jobs{state="queued"})) > 0 and sum(max by (type) (karta_jobs{state="running"}) or vector(0)) == 0
        for: 15m
      - alert: KartaBackgroundStalled   # no replica with the role background, or no Hatchet
        expr: |
          time() - max(karta_background_last_round_timestamp_seconds) > 300
            or absent(karta_background_last_round_timestamp_seconds)
        for: 5m
      - alert: KartaScheduleStopped
        expr: max(karta_schedules{state="stopped"}) > 0
      - alert: KartaMetricsIncomplete   # the numbers behind the two alerts above are missing
        expr: karta_metrics_source_up == 0
        for: 10m
      - alert: KartaCatalogNotListening   # changes take up to KARTA_CATALOG_TTL_SECONDS to show
        expr: karta_catalog_listening == 0
        for: 10m
```

### When background work stands still

Schedules, webhook messages and clean-up run in the background, on the replicas of `karta-app` with the role `background` or `all` (D-185). When nothing has run for five minutes, admins see "Background work has stopped" in the panel, and the metric above grows old. After a pause, a replica that starts has two minutes before the panel says so again; one that starts over and over gets them only once. Maps, layers and sign-in are not affected. Check, in this order:

1. **Does such a replica run?** `docker compose ps`. With `KARTA_SERVER_ROLE=api,tiles` in `.env`, there must be a `karta-background` (`deploy/compose.background.yaml` in `COMPOSE_FILE`).
2. **What does it say?** `docker compose logs karta-app`, or `karta-background` where there is one. It logs once when it loses Hatchet, and connects again by itself. "Hatchet calls this worker PAUSED" means that someone paused it in the dashboard.
3. **Does Hatchet run?** `docker compose ps hatchet-lite` and its log. If uploads stay queued too, it is Hatchet.
4. **Is the token right?** After Hatchet's database was made anew, run `deploy/hatchet/create-token.sh --force`, then `docker compose up -d`.

Nothing is lost meanwhile: what is due runs once when the work goes on. A schedule whose run still waits can be changed, turned off or removed, which drops that run.

### Hatchet's dashboard

Hatchet Lite shows its tasks at `http://127.0.0.1:8888` (`KARTA_HATCHET_PORT`; from elsewhere, through an SSH tunnel). Sign in with `HATCHET_ADMIN_EMAIL` and `HATCHET_ADMIN_PASSWORD`.

| Task | What it is |
|---|---|
| `app_schedule_run` | One download or refresh. Failed here means that the schedule's run failed; the reason is on the layer |

The other tasks are `karta-worker`'s, and are listed in Karta under Activity › Jobs. A run of a schedule can be cancelled in the dashboard, and then shows as cancelled on the layer; one that was still waiting may take 25 minutes to show it. The tasks name ids only, never an address. Karta's own tables stay the record: what the dashboard forgets is not lost.
