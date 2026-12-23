# Operations: backup, restore and upgrade

This page is for whoever runs kartaCMS with Compose ([deployment option A](architecture/05-deployment.md#option-a-one-machine-docker-compose-production), `deploy/compose.yaml`, from a checkout or a release's deploy bundle, or a [split setup](architecture/05-deployment.md#option-a-split-services-elsewhere)). Run every command from the directory that holds the Compose files and `.env`; `COMPOSE_FILE` in `.env` says which services run there. The scripts back up and restore the bundled PostgreSQL, and storage wherever it is; a PostgreSQL someone else runs is backed up with their tools (below). Decisions D-130 and D-131 explain the reasoning.

## What holds state

| What | Where | Back it up? |
|---|---|---|
| The `karta` database: kartaCMS's catalogue (schema `karta`), the tables loaded from uploads (`karta_data`), and any tables of your own you keep in it | the `postgres-data` volume | **Yes** |
| Every file kartaCMS stores: uploads, published builds, exports, sprites, fonts, thumbnails | the storage bucket, under `KARTA_STORAGE_PREFIX` (the `rustfs-data` volume with the bundled RustFS) | **Yes** |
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
3. Stop kartaCMS, if it runs: `docker compose stop karta-app karta-worker caddy`.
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

- while `karta-app` or a worker runs;
- when the storage prefix already holds files (`--force` copies over them, adding what is missing);
- when `.env`'s `KARTA_AUTH_SECRET` or `KARTA_SECRETS_KEY` differ from the backup's (`--force` goes on: everyone signs in again, and proxy secrets must be entered again).

Database passwords in `.env` take effect only when the `postgres-data` volume is first created, which a restore onto a fresh machine does. To change one later, change the role's password in PostgreSQL (`ALTER ROLE karta_app PASSWORD '…'`, as the superuser) and in `.env`, then restart.

CI runs this whole round trip on every change: it backs up, removes every volume and `.env`, restores, and checks that a published layer and a public map still serve.

## Upgrade

Upgrades only go forward. There is no downgrade: to go back, restore the backup made before the upgrade, with the old version's files and image tags.

From 0.1.0 there is no upgrade: 0.2.0 rewrote the migrations (D-138), so it starts with a new database and storage prefix.

From 0.3.0 or 0.3.1, the first start turns roles into teams (D-165), which can't be undone. Single sign-on settings may need a change before that start: see "Upgrading from 0.3.0" in the changelog.

1. Read the version's section of [`CHANGELOG.md`](../CHANGELOG.md), and every section between your version and it.
2. Get the new version's files: `git fetch --tags && git checkout vX.Y.Z`, or unpack the release's deploy bundle over the old one's files (it holds no `.env`, so yours stays). Running containers do not change yet.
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
