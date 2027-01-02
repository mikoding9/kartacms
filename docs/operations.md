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
- **A custom tool** (D-260) has its own releases and its own way to check them. `KARTA_VERSION` never chooses its image.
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
- Anything about the other images of the Compose files (PostgreSQL, RustFS, Caddy). They are pinned by digest there, so they are the ones that kartaCMS was tested with.

The list of contents leaves out what is compiled in without a trace: tippecanoe, spreet, build_pbf_glyphs, and the libraries inside the panel's JavaScript. Their versions are in the Dockerfiles and `pnpm-lock.yaml`.

**Known vulnerabilities:** a weekly scan of `main`, of the latest release and of the images in the Compose files keeps its result in [one issue](https://github.com/mikoding9/kartacms/issues?q=label%3Avulnerability-scan). `docker compose pull` alone brings no fix, since every version is fixed: upgrade to the next release.

## Run two app replicas with Compose

One `karta-app` is enough for most. A second one keeps maps and the panel up while the other restarts, and shares the work of cached and published tiles. It does little for heavy live tiles: there PostgreSQL does the work. The database and the storage still run once.

1. Beside `.env`, make a file `compose.replicas.yaml`. An upgrade leaves it alone.

   ```yaml
   services:
     karta-app:
       scale: 2
       ports: !reset []   # only Caddy reaches them, so they don't ask for the same port
   ```

2. In `.env`, let a container of its own do the background work, and add the file:

   ```dotenv
   COMPOSE_FILE=deploy/compose.yaml:deploy/compose.background.yaml:compose.replicas.yaml
   KARTA_SERVER_ROLE=api,tiles
   ```

3. Start `karta-app` first, because it migrates the database, then the rest:

   ```sh
   docker compose up -d --wait karta-app
   docker compose up -d
   ```

`docker compose ps` now shows two healthy `karta-app`. Caddy finds them by itself and takes turns.

- **Connections:** each replica opens up to `KARTA_DB_POOL_MAX` of its own, so two of them may use twice as many. See [what PostgreSQL allows](architecture/05-deployment.md).
- **Limits on sign-in and password reset** count in each replica, so with two a client gets each limit twice (D-121).
- **Metrics:** let Prometheus read [each replica by its own address](#monitor).
- **Slow live tiles:** serve the layer as cached or published instead. See [layer modes](architecture/04-tile-request-flow.md).

## Several installations under one parent domain

For example `a.example.org` and `b.example.org`. A session of one is never valid on the other, as long as each has its own `KARTA_AUTH_SECRET` and its own database.

- **Give each its own `KARTA_AUTH_SECRET` and database.** The cookie is signed with the secret, and the session is looked up in the database.
- **Serve them over HTTPS.** The sign-in cookies are then bound to the exact host (D-257): another host under `example.org` can neither set them nor put its own before them. Over plain HTTP there is no such protection.
- **Keep other hosts off that parent domain,** the storage host included, or register the parent domain on the [Public Suffix List](https://publicsuffix.org/). Any host under `example.org` can still set so many cookies for `example.org` that a browser drops those of an installation, which signs people out. No cookie name stops that. On the list, browsers treat each name under the domain as a site of its own. It reaches browsers with their releases, so it takes months to hold everywhere.

## What holds state

| What | Where | Back it up? |
|---|---|---|
| The `karta` database: kartaCMS's catalogue (schema `karta`), the tables loaded from uploads (`karta_data`), and any tables of your own you keep in it | the `postgres-data` volume | **Yes** |
| Every file kartaCMS stores: uploads, published builds, exports, photos and PDFs on features, sprites, fonts, thumbnails | the storage bucket, under `KARTA_STORAGE_PREFIX` (the `rustfs-data` volume with the bundled RustFS) | **Yes** |
| `.env`, above all `KARTA_AUTH_SECRET` and `KARTA_SECRETS_KEY` | the file | **Yes**. Without `KARTA_SECRETS_KEY`, stored proxy secrets can't be decrypted |
| The tile cache (`karta.tile_cache`) | the `karta` database | No: it rebuilds itself, and the backup leaves its rows out |
| The job queue (the schema `workhorse`) | the `karta` database | No: kartaCMS's `jobs` table is the record, and the backup leaves the queue out. `karta-app` makes it again at its start |
| Caddy's certificates (`caddy-data`) | | No: Caddy requests new ones |

## Back up

```sh
scripts/backup.sh                # into ./backups/karta-backup-<UTC time>/
scripts/backup.sh --out /mnt/backups
```

The script makes a new directory holding:

- `karta.dump`: the whole `karta` database (`pg_dump -Fc`), without the tile cache's rows and without the job queue;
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

**The storage key:** the scripts use `KARTA_BACKUP_STORAGE_ACCESS_KEY`, which may list, read and write but not delete, or karta-app's key without one. A key that is refused stops a backup, and stops a restore before it touches the database. See [Storage keys](#storage-keys).

**Storage outside Compose:** with an external S3-compatible store, the script copies from `KARTA_STORAGE_ENDPOINT`. Set `KARTA_BACKUP_STORAGE_ENDPOINT` if that address only works from the host. **A database outside Compose** (a provider's, or `compose.utils.yaml` on another machine) is not covered by the scripts, which stop and say so: use the provider's backups, or `pg_dump -Fc --exclude-table-data=karta.tile_cache --exclude-schema=workhorse` and `pg_restore` against it yourself, then copy storage, in the same order. With the job queue in the dump, a restore would start old jobs again.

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
   - **replaces** the `karta` database with the dump. A `--karta-only` backup replaces only the two schemas, removes the job queue, and leaves your own tables as they are;
   - says how many jobs were queued or running at backup time;
   - copies the files into the storage prefix.
5. Start kartaCMS: `docker compose up -d`. `karta-app` makes the job queue again, and the worker its schedule. About a minute later `karta-app` marks those unfinished jobs as failed ("This job was interrupted before it finished. Retry it."), as the new queue doesn't know them. Retry them on the Jobs page.

The restore refuses:

- while `karta-app`, `karta-background` or a worker runs here;
- when the storage prefix already holds files (`--force` copies over them, adding what is missing);
- when `.env`'s `KARTA_AUTH_SECRET` or `KARTA_SECRETS_KEY` differ from the backup's (`--force` goes on: everyone signs in again, and proxy secrets must be entered again).

Database passwords in `.env` take effect only when the `postgres-data` volume is first created, which a restore onto a fresh machine does. To change one later, see [Replace a secret](#replace-a-secret).

After a restore, a registered table that an admin had unlocked for editing (D-192) is locked again when the dump made the table anew: this is so for your own tables in a full backup, and not for a `--karta-only` one that left them in place. The unlock is for one table, and one made again under its name is another. An admin unlocks it again on the layer's page; nothing else is lost.

CI runs this whole round trip on every change: it backs up, removes every volume and `.env`, restores, and checks that a published layer and a public map still serve.

## Remove an instance from a shared PostgreSQL server

Where several instances share a PostgreSQL server (D-209), `scripts/db-setup.sh --remove-instance NAME` drops one of them: the database `NAME` and the logins `NAME_owner`, `NAME_app` and `NAME_worker` (D-255). **It can't be undone.**

1. Back up the database, if you may want it again: `pg_dump -Fc --exclude-table-data=karta.tile_cache --exclude-schema=workhorse -d <URL of the database NAME> -f NAME.dump`. Copy its files in storage too, as [Back up](#back-up) says.
2. Stop the instance's containers: `docker compose stop karta-app karta-worker`, and `karta-background` where you have one. Do it on every machine that runs one of them. Close any `psql` and any pooler that is connected to the database.
3. Remove it, as the role that made it or as a superuser:

   ```sh
   KARTA_DB_ADMIN_URL=postgresql://admin:…@host:5432/postgres scripts/db-setup.sh --remove-instance NAME
   ```

   It says what it will drop and asks you to type the name. Where there is no terminal, pass `--confirm NAME`. It needs no `.env`.

It refuses, and removes nothing:

- **a name that is not an instance.** Nothing marks an instance, so the script knows one by what `--instance` leaves: the three logins, `NAME_app` in the group `karta_app` and `NAME_worker` in `karta_worker`, and their right to connect to the database. The names that `--instance` refuses are refused here too;
- **while anyone is connected to the database.** It lists the sessions by login and application. It never ends a session itself: one that is cut off may be in the middle of a job;
- a role that is neither the one that made the instance nor a superuser;
- when `KARTA_DB_ADMIN_URL` connects to the database `NAME` itself. Connect to another one, such as `postgres`.

It can run again. When nothing is left it says so and ends well. When the database is dropped and the logins are not, because they still own something or hold a right in another database, it shows what PostgreSQL said and ends with an error. Give what they own there to another role, revoke what they were granted, and run it again.

It leaves:

- **the instance's files in object storage, its backups and its `.env`.** Remove them yourself. Its job queue goes with the database;
- **the groups `karta_app` and `karta_worker`,** which the other instances use. After the last instance they are still there. To use the server for a single install then, drop them by hand: `DROP ROLE karta_app, karta_worker`;
- every other instance, to whose databases it never connects.

## Upgrade

Upgrades only go forward. There is no downgrade: to go back, restore the backup made before the upgrade, with the old version's files and image tags.

From 0.1.0 there is no upgrade: 0.2.0 rewrote the migrations (D-138), so it starts with a new database and storage prefix.

From 0.3.0, the first start turns roles into teams (D-165), which can't be undone. Single sign-on settings may need a change before that start: see "Upgrading from 0.3.0" in the changelog.

From 0.4.0, rebuild published point layers after the upgrade: see "Upgrading from 0.4.0" in the changelog.

From 0.18.0 or older to 0.19.0 or later, the job queue changes, and the steps below are not enough: see [From Hatchet to the queue in PostgreSQL](#from-hatchet-to-the-queue-in-postgresql).

1. Read the version's section of [`CHANGELOG.md`](../CHANGELOG.md), and every section between your version and it.
2. Get the new version's files: `git fetch --tags && git checkout vX.Y.Z`, or [check](#check-a-release-before-running-it) the release's deploy bundle and unpack it over the old one's files, in their folder: `tar xzf kartacms-deploy-X.Y.Z.tar.gz --strip-components=1` (it holds no `.env`, so yours stays). Running containers do not change yet.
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
7. When you are sure you won't go back, remove the old version's images, up to 1.8 GB: `docker image rm ghcr.io/mikoding9/kartacms/karta-app:<old version> ghcr.io/mikoding9/kartacms/karta-worker:<old version>`.

**A new PostgreSQL major version** (the changelog says so when the PostgreSQL image moves to one) can't start on the old data volume. Upgrade by back-up and restore instead: back up with the old version, stop everything, remove the `postgres-data` volume (`docker compose down`, then `docker volume rm <project>_postgres-data`), take the new version's files, and restore.

### From Hatchet to the queue in PostgreSQL

Until 0.18, kartaCMS used Hatchet for its jobs. From 0.19.0 on the job queue is in its own PostgreSQL (D-279). Maps and the panel are away during this upgrade, as `karta-app` is stopped first. It can be made from 0.13.0 or later.

1. **Let the jobs end.** On the Jobs page nothing should be queued or running. What is unfinished isn't lost: it is marked as failed afterwards, and can be retried.
2. Back up with the version you have: `scripts/backup.sh`. **This is the only way back.**
3. Stop everything of kartaCMS, on every machine that runs a part of it: `docker compose stop karta-app karta-worker`, and `karta-background` where you have one. A worker of an older version can't work with the new database.
4. Give the role that migrates one more right. With the bundled PostgreSQL:

   ```sh
   docker compose exec postgres psql -U postgres -d karta -c 'GRANT TEMPORARY ON DATABASE karta TO karta_owner'
   ```

   With a PostgreSQL that `scripts/db-setup.sh` has set up, run the new version's script again once you have its files (step 5), for several instances once for each with `--instance NAME`. With one address in `KARTA_DATABASE_URL` for everything, there is normally nothing to do. If the right is missing, `karta-app` stops before it changes anything, and Compose only says that it is unhealthy. `docker compose logs karta-app` shows the command; after it, `docker compose up -d` again.
5. Get the new version's files, as in step 2 [above](#upgrade), and change `.env`:
   - `KARTA_VERSION` to the new version;
   - take `deploy/compose.hatchet.yaml` out of `COMPOSE_FILE`, if it is there.

   Unpacking a bundle deletes no old files, and with them Hatchet could go on running. Delete them: `rm -rf deploy/hatchet deploy/compose.hatchet.yaml deploy/compose/compose.hatchet.yaml`.
6. Start, and remove the container of Hatchet with it:

   ```sh
   docker compose pull
   docker compose up -d --remove-orphans
   ```

   `--remove-orphans` removes every container of this Compose project that `COMPOSE_FILE` no longer names.
7. Check, as above. About a minute after the start, jobs that were unfinished are marked as failed: retry them on the Jobs page. Runs of schedules that were under way start again by themselves.

**To go back,** [restore](#restore) the backup of step 2 with the old version's files:

1. Stop kartaCMS: `docker compose stop karta-app karta-worker`, and `caddy` and `karta-background` where you have them.
2. Unpack the old version's bundle over the files. Take `.env` from the backup, where it is called `env`: it has the old `KARTA_VERSION`, `COMPOSE_FILE` and Hatchet's settings.
3. `scripts/restore.sh <backup> --force`. It needs `--force`, because the files are still in storage.
4. If that ends with "could not create a Hatchet token", this PostgreSQL has no database for Hatchet: you removed it, or 0.19 made the volume. Make it:

   ```sh
   docker compose exec postgres bash /docker-entrypoint-initdb.d/10-karta.sh
   docker compose restart hatchet-lite
   deploy/hatchet/create-token.sh --force
   ```
5. `docker compose up -d`.

**When you are sure you won't go back,** remove what Hatchet left:

- the lines in `.env` that begin with `HATCHET_` or `KARTA_HATCHET_`. Nothing reads them, and they do no harm;
- its volume: `docker volume rm <project>_hatchet-config`, with `kartacms` as the project unless you chose another name;
- its database and role: `docker compose exec postgres psql -U postgres -c 'DROP DATABASE hatchet' -c 'DROP ROLE hatchet'`. On a PostgreSQL server that you share, look first whether someone else uses them;
- its image, which `docker image ls` shows.

With Hatchet Cloud or a Hatchet of your own, delete the token there.

## Many visitors at once

A live tile is a query in PostgreSQL. With the default of 10 database connections, 7 are for what visitors ask, and a fast laptop gave about 150 live tiles a second at any load: more visitors wait longer, and after 15 seconds in the queue they get `503`. Cached tiles came at about 3,000 a second and published ones at about 3,900. All of it is measured in [`speed.md`](speed.md#tiles-under-load).

- For a layer that many people read, choose cached or published mode. A large layer says so itself on its page.
- `KARTA_DB_POOL_MAX` raises the number of connections, where PostgreSQL has cores to spare. On a server with fewer cores, the live tiles a second fall with them.

## Uploaded files and the room they take

kartaCMS keeps the file of every upload, so that the data can be loaded again and downloaded. A file takes room in the bucket, under `uploads/`, and counts against the storage limit of the person who sent it (`KARTA_USER_STORAGE_MAX_BYTES`) and against that of the whole installation (`KARTA_STORAGE_MAX_BYTES`).

**A limit for the whole installation** (D-263)

`KARTA_STORAGE_MAX_BYTES` is the most that everyone together may store, in bytes. It is unset by default: no limit. Set it where several installations share a database server or a disk, or to keep one installation to a size.

- **It counts what people sent,** admins too: uploaded files, files that schedules fetched, photos, PDFs, pictures on maps' pages, and the tables of layers made from other layers. A deleted person's files count as long as they are there.
- **It does not count what kartaCMS makes from them:** the tables that files are loaded into, tiles, prepared rasters, exports, and the smaller versions of photos. Plan for 3 to 5 times the files. To keep the disk under a size, set the limit to a third or a fifth of it, and watch `karta_database_size_bytes`.
- **When it is reached,** every new file is refused with `409 installation_storage_limit`, for admins too. The message says how much the installation has left, or that it is full when nothing is. Schedules fail with that reason. Everything that is there stays readable. Deleting files makes room: Files › Uploads lists those that no layer uses.
- **Lowering it deletes nothing.** Nobody can add files until enough are deleted.
- **It can be passed in two ways.** Files sent again to an address after their upload was aborted or deleted are held to 3 times the limit, with what is used, until the clean-up removes them about an hour and a half later. And layers that are made from other layers for several people at the same moment can each take the room that was left when they began.
- **What the check costs:** it runs only when a file is added, and those who add files at the same moment wait for each other for that long. Measured as below: 1.5 ms with 200 uploads and 500 photos, 10 ms with 5,000 and 50,000, and 27 ms with 50,000 and 500,000, or 66 ms there while 20,000 uploads were begun within the last hour and a half.
- **Reading it:** the dashboard's Storage card for admins, and the metrics under [What the installation stores](#what-the-installation-stores). From nine tenths of the limit the card says "Nearly full". Where people add files, they see what the installation uses beside their own use. A script reads the room left with `GET /api/me/storage`, which a personal API key may use (D-264): the figures of the key's own person, and the installation's. The refusal's body has `limit` and `used` too, and the operator's script reads the metrics.
- It holds beside `KARTA_USER_STORAGE_MAX_BYTES`: a file must fit in both.

**When a file goes by itself**

- An upload that was never completed is aborted a day after its last change.
- A schedule keeps the present file and the one before.
- After someone replaces a layer's data, the present file and the one before stay. An older one is deleted a day after the replace that pushed it out: the grace period of replaced builds, `KARTA_BUILD_GRACE_PERIOD`. After the upgrade to the version that began this, nothing is deleted for that period.
- Deleting a layer in the panel deletes its file too, unless the person unticks the box. Through the API the file stays unless the request names it (`deleteUpload`).

**What stays, and counts, until someone deletes it:** the file of a layer that was deleted without it, and a file whose load failed or was cancelled. These are the files that no layer uses. Files › Uploads lists them with the filter **No layer uses it**, says how much they hold and whose storage they count for, and deletes them one by one or all that are ticked.

**The file before the present one** counts too, but is not one of them: the list shows it as **Earlier file of** its layer. It can be deleted by hand. It becomes a file that no layer uses when its layer is deleted.

**`KARTA_UNUSED_UPLOAD_DAYS`** deletes such a file once nothing has used it for so many days. It is unset by default: nothing is deleted. Where it is set, the panel tells people after how many days such files are deleted. Set it in `.env`, for example to `30`, and run `docker compose up -d`.

- The days count from when the file was last used, not from when it was uploaded. For files that were unused before the upgrade to the version with this setting, they count from that upgrade.
- A failed load can be retried until its file goes. Each retry starts the count again.
- The replica with the role `background` does it, every 10 minutes, and writes a line to its log for each file: `Deleted upload <id>: no layer had used it for 30 days.`
- Files that a schedule fetched, the zips of photo imports and the sample data are not touched by it.

**Other things hold more room than the uploads:** the tile files and rasters built from them, the tables in PostgreSQL, exports until they expire, and photos. Plan for 3 to 5 times the uploaded files.

**Not found by anything:** an object under `uploads/` that has no record, which a crash between two steps can leave. Compare the bucket with `karta.uploads.storage_key` if the numbers do not add up.

## Storage keys

karta-app, karta-worker and the backup can each have a storage key of their own, with the least rights that its work needs (D-221). A fresh install with the bundled RustFS has them. One key for everything goes on working.

| Setting | Whose | Without it |
|---|---|---|
| `KARTA_STORAGE_ACCESS_KEY`, `KARTA_STORAGE_SECRET_KEY` | karta-app's | needed |
| `KARTA_WORKER_STORAGE_ACCESS_KEY`, `KARTA_WORKER_STORAGE_SECRET_KEY` | karta-worker's | karta-app's key |
| `KARTA_BACKUP_STORAGE_ACCESS_KEY`, `KARTA_BACKUP_STORAGE_SECRET_KEY` | `scripts/backup.sh` and `restore.sh` | karta-app's key |
| `KARTA_STORAGE_ADMIN_ACCESS_KEY`, `KARTA_STORAGE_ADMIN_SECRET_KEY` | the root key of the bundled RustFS, for `rustfs-init`, its console and `scripts/storage-setup.sh`. No part of kartaCMS gets it | karta-app's key |

What each may do, under `KARTA_STORAGE_PREFIX` only. R read, W write, D delete, L list:

| Folder | karta-app | karta-worker | Backup |
|---|---|---|---|
| `uploads/` | R W D | R D L | R W L |
| `builds/`, `exports/` | R | R W D L | R W L |
| `attachments/` | R; W D of the originals | R W D L | R W L |
| `sprites/` | R; W D of the icons | R of the icons, W of the builds, D L | R W L |
| `fonts/` | R; W D of the source | R of the source, W of the builds, D L | R W L |
| `thumbnails/` | R W D | D L | R W L |
| `catalogue/` | R W | D L | R W L |
| `map-images/` | R W D | nothing | R W L |

- **A signed address has the rights of the key that signed it.** Only karta-app signs, so browsers can send and fetch what karta-app may write and read, and a new key ends every address signed with the old one.
- karta-app may also list the prefix. It uses that only to tell a missing file from a refused one: S3 answers 403 to both when a key may not list.
- The backup's key can't delete, but it can overwrite files, as a restore must.

**When a key lacks a right,** kartaCMS starts all the same. karta-app and karta-worker each try their key at the start and log what it may not do, such as `write uploads/`, never the key. For karta-app, `GET /api/health` (and `/pub/health`) says the same under `storage`: `status` is `checking`, `ok`, `refused` or `unreachable`, and `refused` lists what is missing. The HTTP status stays 200, because tiles from the database still work. karta-app looks again every hour, and more often while something is wrong. The worker's result is only in its log.

### Move an existing install to limited keys

Nothing has to change at an upgrade: with the old `.env`, all parts go on using the one key, which with the bundled RustFS is its root key. To move over with the bundled RustFS:

1. Back up: `scripts/backup.sh`.
2. In `.env`, set `KARTA_STORAGE_ADMIN_ACCESS_KEY` and `KARTA_STORAGE_ADMIN_SECRET_KEY` to the **present** values of `KARTA_STORAGE_ACCESS_KEY` and `KARTA_STORAGE_SECRET_KEY`.
3. Give `KARTA_STORAGE_*`, `KARTA_WORKER_STORAGE_*` and `KARTA_BACKUP_STORAGE_*` new pairs: a name each, such as `karta-app`, `karta-worker` and `karta-backup`, and a secret each from `openssl rand -hex 24`.
4. `docker compose up -d`. `rustfs-init` makes the keys; `docker compose logs rustfs-init` names them.
5. Check `"storage"` in `/api/health` and `docker compose logs karta-worker`.

Uploads and downloads in progress fail once, because their addresses were signed with the old key. In a split setup, the machine with the storage needs all four pairs; one with only karta-app needs `KARTA_STORAGE_*`, one with only a worker may have the worker's pair alone, under either name.

**To change a secret,** put a new one in `.env` and run `docker compose up -d`; `rustfs-init` updates the key. To change a key's *name*, delete the old user in RustFS's console afterwards: `rustfs-init` never removes one. The root key's secret can be changed the same way.

### Keys at a provider

The policies are in [`deploy/storage/`](../deploy/storage): `karta-app.json`, `karta-worker.json` and `karta-backup.json`. Fill in the bucket and the prefix, which ends in `/`:

```sh
sed -e 's#BUCKET#my-bucket#g' -e 's#PREFIX#karta/#g' deploy/storage/karta-app.json
```

- **AWS:** make an IAM user for each, attach its policy inline, and make an access key. Without a prefix (`-e 's#PREFIX##g'`), also take the `Condition` out of `karta-app.json` and `karta-backup.json`: a list of the whole bucket names no prefix. The policies are written from AWS's documentation and tested against RustFS, not against AWS itself. A bucket encrypted with a KMS key of your own needs rights on that key as well.
- **Cloudflare R2:** a token can be limited to a bucket and to reading or to reading and writing, but not to a prefix or to single actions ([documentation](https://developers.cloudflare.com/r2/api/tokens/)). So give kartaCMS a bucket of its own and make an "Object Read & Write" token for it for each part. That lets you replace one without the others, and none reaches another bucket, but each can do everything in this one.
- **Another RustFS,** or one that several instances share: `scripts/storage-setup.sh --rustfs-keys` makes the bucket and the keys that `.env` names. Run it with each instance's `.env`; give each its own prefix and its own key names. An instance's keys then can't read, list or change another's files. The CORS rules belong to the bucket, so `KARTA_STORAGE_CORS_ORIGINS` must name the addresses of all instances.

### What RustFS does not refuse

Checked with the pinned version by `scripts/smoke/storage-keys.sh`, which tries every folder and action with each key:

- Its admin interface refuses the limited keys everything but `accountinfo`. That one answers any key, with the key's own name and policy and the number of disks, and nothing about other keys.
- A limited key can ask for temporary credentials (`AssumeRole`). They have the same rights, but whether they end when the key is replaced was not checked.
- The root key is above every policy.

From outside, Caddy passes on only the bucket's path. RustFS's admin interface, console and health check are reachable on `KARTA_BIND_ADDRESS` alone.

## Replace a secret

`karta-app` and `karta-worker` refuse to start while a secret still has its value from `.env.example`, unless `KARTA_PUBLIC_APP_URL` is an address of this machine: `localhost`, a name under `.localhost`, or a loopback address such as `127.0.0.1` (D-223). Those values are public. The log names the settings, never a value.

**Before the first start,** `scripts/fill-secrets.sh` gives each of them a random value, and makes `KARTA_SECRETS_KEY`. It changes nothing when there is data: when Docker has a data volume of this Compose project. To replace them later, or any other secret:

1. Back up: `scripts/backup.sh`.
2. For a database password, change it in PostgreSQL first. PostgreSQL asks for the new one twice, and neither shows nor logs it:

   ```sh
   docker compose exec postgres psql -U postgres -c '\password karta_app'
   ```

3. Put the new values in `.env`. `openssl rand -hex 24` makes one.
4. `docker compose up -d`, from a shell that has not exported `.env`. With several machines, change `.env` on each.
5. Look at `docker compose ps`, and at `"storage"` in `/api/health`.

| Setting in `.env` | Before the start | What people notice |
|---|---|---|
| `KARTA_AUTH_SECRET` | | Everyone signs in again |
| `KARTA_TILE_TOKEN_SECRET` | To change it without a gap, move the old value to `KARTA_TILE_TOKEN_PREVIOUS_SECRET` for one token lifetime (5 minutes), then remove that line | Without that, open maps with private layers may miss tiles until they fetch a new token |
| `KARTA_ADMIN_PASSWORD` | It only counts while there are no users. Remove it together with `KARTA_ADMIN_EMAIL`. **If that person still has the example password, change it in the panel as well.** With `KARTA_ADMIN_PASSWORD_TEMPORARY=true` at the first start, the admin had to choose their own at their first sign-in (D-259), and this value opens nothing since | |
| `KARTA_POSTGRES_SUPERUSER_PASSWORD` | `\password postgres` | |
| `KARTA_OWNER_DB_PASSWORD`, `KARTA_APP_DB_PASSWORD`, `KARTA_WORKER_DB_PASSWORD` | `\password karta_owner`, `karta_app`, `karta_worker`. With a database elsewhere, there, and in the three database addresses | A short interruption |
| `KARTA_STORAGE_SECRET_KEY` and the other storage secrets | Nothing with the bundled RustFS. At a provider, make a new key there | Uploads and downloads in progress fail once |

### After a leak

Someone else may know a secret: a copied `.env` or backup, a value in a log or a repository. Replace it at once, before you look into how it happened. The steps are those above, with these differences:

| Leaked | Do this too | What it opened |
|---|---|---|
| `KARTA_AUTH_SECRET` | Every sign-in ends by itself. API keys go on working, as they don't depend on it. Look through the audit log for changes nobody made | It protects all sign-ins, so take it that any account could have been used |
| `KARTA_TILE_TOKEN_SECRET` | **Don't** keep the old value in `KARTA_TILE_TOKEN_PREVIOUS_SECRET`, and remove that line if there is one. Change it on all replicas together | Reading every layer, private ones too |
| A storage secret | At a provider, delete the old key there. With the bundled RustFS, `docker compose up -d` is enough, and addresses signed with the old key end too. If it was `KARTA_STORAGE_ADMIN_SECRET_KEY`, look in RustFS's console for users and keys that aren't yours | The folders in [Storage keys](#storage-keys); with the admin key, everything in that storage |
| A database password | End the connections that are open, or they go on with the old password (below) | What that role may do. `karta_app` and `karta_owner` read all data and the accounts, so change `KARTA_AUTH_SECRET` too, and let everyone set a new password. After `postgres` or `karta_owner`, look for roles that aren't yours (`\du` in psql), or restore a backup from before |
| `KARTA_SECRETS_KEY` | Move it to `KARTA_SECRETS_PREVIOUS_KEY`, set a new one, save each proxy and schedule secret again and make new webhook secrets, then remove the previous one | Nothing without the database. With it, the secrets of remote layers, schedules and webhooks: change those at the other servers too |
| All of `.env`, or a backup with it | All of the above, and what you set yourself: the mail password in `KARTA_SMTP_URL`, `KARTA_SSO_CLIENT_SECRET`, `KARTA_METRICS_TOKEN` | Everything |

**A database password.** Change it in PostgreSQL and in `.env`, run `docker compose up -d`, then end what is still connected as that role. Karta connects again by itself:

```sh
docker compose exec postgres psql -U postgres -c "SELECT count(pg_terminate_backend(pid)) FROM pg_stat_activity WHERE usename = 'karta_app' AND pid <> pg_backend_pid()"
```

Afterwards, look at Karta's audit log and at the containers' logs for what you don't recognise. If files or rows may have been changed, restore a backup from before the leak. A leaked API key of a person is revoked in the panel, and needs none of this.

These steps were tried with the bundled services: the old sign-in, tile token, storage keys, signed address and database passwords were all refused afterwards. Those for a storage provider were not tried.

## Monitor

`GET /api/health` (`/pub/health` on a replica with the role `tiles` alone) says that a replica is up, and under `storage` whether its [storage key](#storage-keys) may do what it needs. For more, `karta-app` reports metrics in Prometheus form (D-183).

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
| `karta_http_requests_total{route,method,status}` | Requests answered. `route` is a pattern such as `/api/layers/:id`, never the address asked for; the panel's pages and files are `/*`. A status of `499` is a visitor who left before the answer (D-250) |
| `karta_http_request_duration_seconds{route,method}` | Histogram of the time to the start of the answer; a download or a stream goes on after it |
| `karta_tiles_total{source,cache}` | Tiles answered. `source`: `live`, `cached`, `published`, `raster` (an uploaded raster) or `remote` (the proxy). `cache`: `hit`, `miss` or `stale` for cached layers, else `none` |
| `karta_db_pool_connections{state}`, `karta_db_pool_max_connections`, `karta_db_pool_waiting` | The replica's database pool, and queries waiting for a connection |
| `karta_public_db_queue_waiting` | Queries waiting in this replica's public database queue |
| `karta_public_db_queue_wait_seconds` | Histogram of queue time for queries that waited and were then admitted |
| `karta_public_db_queue_rejected_total{reason}` | Public queries turned away because of the total queue cap (`full`), the per-address cap (`client_limit`), or the wait deadline (`timeout`), and queued queries dropped when the client disconnected (`cancelled`) |
| `karta_catalog_age_seconds`, `karta_catalog_listening` | How old the catalogue in memory is, and whether changes to it arrive at once. Without requests the age grows, which is harmless. Only on replicas with the role `tiles` or `all` |
| `karta_jobs{type,state}` | Jobs on record. The worker is seen through these |
| `karta_schedules{state}` | Layer schedules: `ok`, `failing`, or `stopped` after ten failures |
| `karta_webhook_messages_waiting` | Webhook messages not delivered yet |
| `karta_background_last_round_timestamp_seconds` | When the background work last ran with its worker in the job queue; written at every round, each 15 seconds (D-185, D-279). Missing until the first time |
| `karta_storage_counted_bytes{kind}` | **Exact.** What counts against the storage limits, of everyone together (D-263). `kind`: `uploads`, `attachments` (photos and PDFs), `map_pictures`, `made_layers` (the tables of layers made from other layers). The sum over the kinds is what `KARTA_STORAGE_MAX_BYTES` limits |
| `karta_storage_limit_bytes` | `KARTA_STORAGE_MAX_BYTES`. Missing where the installation has no limit |
| `karta_database_size_bytes` | **Exact.** The size of this installation's database, as PostgreSQL gives it: every table, with indexes, the tile cache and the tables of loaded data |
| `karta_storage_objects_bytes{kind}` | **An estimate.** What lies in object storage as the records say. `kind`: `uploads`, `builds` (tiles and prepared rasters in use), `replaced_builds` (those that wait for the clean-up), `exports`, `attachments`, `attachment_versions` (the smaller versions of photos), `map_pictures` |
| `karta_metrics_source_up{source}` | 0 when this scrape could not read the jobs, schedules, webhooks or storage figures; their numbers are then missing |
| `process_*`, `nodejs_*`, `karta_build_info{version,role}` | Memory, CPU, how late the event loop runs, the version and the role |

Jobs, schedules, webhooks and the storage figures come from the database, so every replica that reports them reports the same number: use `max`, not `sum`. Replicas with the role `tiles` alone leave them out. The replicas for background work have no published port: let Prometheus reach them on the Compose network, as `karta-background:3000`. No metric names a layer, a map, a person, an address or a key.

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
      - alert: KartaJobsNotStarting   # no worker
        expr: sum(max by (type) (karta_jobs{state="queued"})) > 0 and sum(max by (type) (karta_jobs{state="running"}) or vector(0)) == 0
        for: 15m
      - alert: KartaBackgroundStalled   # no replica with the role background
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
      - alert: KartaStorageNearlyFull   # over 90 % of KARTA_STORAGE_MAX_BYTES; at 100 % uploads are refused
        expr: |
          sum(max by (kind) (karta_storage_counted_bytes))
            / max(karta_storage_limit_bytes) > 0.9
        for: 15m
```

### What the installation stores

Four figures say how much room an installation takes (D-263). An admin sees the same ones on the dashboard, in the Storage card.

- **`karta_storage_counted_bytes` is the number that the limit is judged by.** It is exact. It counts what people sent and what still exists: uploaded files, those under way by their announced size, files that schedules fetched, photos, PDFs, pictures on maps' pages, and the tables of layers made from other layers. Admins' files count, and so do the files of people who were deleted. It is not the room on the disk: tables, tiles and exports made from the files come on top.
- **`karta_database_size_bytes` is the room in PostgreSQL.** It is exact, and it is what fills a database server that several installations share. It has every table of loaded data with its indexes, and the tile cache, which grows and shrinks with use.
- **`karta_storage_objects_bytes` is the room in the bucket, as far as kartaCMS has a record of it.** It is an estimate. kartaCMS never lists the bucket. So these are not in it: a file without a record, which a crash during an upload can leave; the parts of an upload in parts that was never completed, until the store or the clean-up removes them; files sent again to an old address, for about an hour and a half; and thumbnails, sprites and fonts, whose sizes are not written down. Compare it with the store's own figure for the prefix now and then. A store's figure that is much larger means files without a record.
- **How fresh they are:** each replica reads them once a minute and answers scrapes from that in between. One reading is two statements that scan the files' tables. Measured on a laptop with generated rows: 1 ms with 200 uploads and 500 photos, 11 ms with 5,000 uploads and 50,000 photos, and 55 to 85 ms with 50,000 uploads and 500,000 photos.
- **Total use in the bucket,** as far as it is known: `sum(max by (kind) (karta_storage_objects_bytes))`.

### When public requests queue

What visitors ask of the database has its own part of the connections, with a queue in front (D-223). Each replica has its own.

- **How long they wait:** `histogram_quantile(0.95, sum by (le) (rate(karta_public_db_queue_wait_seconds_bucket[5m])))`. It counts only queries that had to wait and got their turn.
- **Why some are turned away:** `sum by (reason) (rate(karta_public_db_queue_rejected_total[5m]))`. Many `cancelled` are no trouble: people move the map on before a tile is there. A live tile that is already being drawn is stopped then too (D-250).
- **What clients see:** `503` with `Retry-After`, as `server_busy` when the queue had no room or no turn in time, and as `query_timed_out` when PostgreSQL took too long. A `429` is a rate limit, and has nothing to do with this queue.

If PostgreSQL's processor is busy, more connections don't help: serve the heavy layers as cached or published. If it is not, raise `KARTA_DB_POOL_MAX`; seven in ten are for the public queries. `KARTA_PUBLIC_QUERY_TIMEOUT_SECONDS` is both the longest wait and the longest a query may run.

### When background work stands still

Schedules, webhook messages and clean-up run in the background, on the replicas of `karta-app` with the role `background` or `all` (D-185). When nothing has run for five minutes, admins see "Background work has stopped" in the panel, and the metric above grows old. After a pause, a replica that starts has two minutes before the panel says so again; one that starts over and over gets them only once. Maps, layers and sign-in are not affected. Check, in this order:

1. **Does such a replica run?** `docker compose ps`. With `KARTA_SERVER_ROLE=api,tiles` in `.env`, there must be a `karta-background` (`deploy/compose.background.yaml` in `COMPOSE_FILE`).
2. **What does it say?** `docker compose logs karta-app`, or `karta-background` where there is one. It says once that the job queue can't be reached, and once that it is connected again.
3. **Does PostgreSQL answer?** `docker compose ps postgres` and its log. The job queue is in it.
4. **Does the address go through a pooler?** `KARTA_LISTEN_DATABASE_URL` must reach PostgreSQL directly.

Nothing is lost meanwhile: what is due runs once when the work goes on. A schedule whose run still waits can be changed, turned off or removed, which drops that run.

### When the worker has stopped

"The worker has stopped" means that the background work runs, but the job queue has had no `karta-worker` for five minutes (D-239). Uploads, map tiles, exports and other jobs stay queued, and start by themselves once it is back. Look at `docker compose ps karta-worker` and `docker compose logs karta-worker`. "waiting for karta-app to set up the job queue" means that `karta-app` has not started since the upgrade, or that the two have different versions.

### Look into the job queue

What people need to know of a job is on the Jobs page. The queue itself is in the schema `workhorse` of the `karta` database (D-279), and has no page of its own. To look into it, open `psql`:

```sh
docker compose exec postgres psql -U postgres -d karta
```

**How much waits and runs, in each queue.** `ready` waits for a place, `scheduled` for its next attempt, and `active` is at work.

```sql
SELECT r.queue_name, r.state, count(*) AS runs, now() - min(t.created_at) AS oldest
FROM workhorse.task_runtime r JOIN workhorse.task t ON t.id = r.task_id
GROUP BY 1, 2 ORDER BY 1, 2;
```

| Queue | What is in it | At once |
|---|---|---|
| `heavy` | Map tiles, rasters, layers made from others | 2 for each worker |
| `loads` | Files that are loaded into tables | 8 for each worker, 4 for one person |
| `light` | Exports (2 at once over all workers), icons, fonts, photos, clean-up | 12 for each worker |
| `downloads` | The runs of schedules, which `karta-app` does itself | 4 over all replicas |

**Each run, with its job.** `last_sign` is when its worker last said that it is at work, which it does every 15 or 20 seconds. After a minute without, another worker takes the run.

```sql
SELECT t.task_type, j.status AS job, r.state, r.current_attempt AS attempt, t.max_attempts AS of,
  now() - r.heartbeat_at AS last_sign, r.worker_id, j.id AS job_id
FROM workhorse.task_runtime r JOIN workhorse.task t ON t.id = r.task_id
LEFT JOIN karta.jobs j ON j.run_id = t.id::text
ORDER BY t.created_at;
```

**Who takes jobs.** One row for each queue of a worker. A worker that was killed stays in the list for a while, with an old `last_sign`.

```sql
SELECT worker_name, hostname, queue_names, active_slots || ' of ' || concurrency AS busy,
  now() - last_heartbeat_at AS last_sign
FROM workhorse.worker_registry ORDER BY 1, 2, 3;
```

**How runs ended in the last day:**

```sql
SELECT t.task_type, o.state, count(*)
FROM workhorse.task_outcome o JOIN workhorse.task t ON t.id = o.task_id
WHERE o.finished_at > now() - interval '1 day'
GROUP BY 1, 2 ORDER BY 1, 2;
```

**Only look.** Cancel and retry jobs in the panel, or with the API: that changes the job and its run together. Don't change these tables by hand, and don't drop the schema while kartaCMS runs. Finished runs are deleted after 14 days. kartaCMS's own record of jobs isn't shortened by that.

### What a restart of PostgreSQL does to jobs

Nothing is lost, and nothing has to be done. Jobs are rows in the database, so those that wait are still there afterwards.

- **Jobs at work wait for PostgreSQL,** for 10 minutes at most, and go on where they were. One that was in the middle of a statement or a load begins again from the start, as its next attempt. Most kinds of jobs have three.
- **Nothing new starts** while PostgreSQL is away. `karta-app` and `karta-worker` connect again by themselves. No container has to be restarted.
- **In the panel** such a job stays "Running", and its progress can go back.
- **If it is away for longer than 10 minutes,** a job at work may use up an attempt. When the last one is used up, the job fails and can be retried.

A planned restart or stop of `karta-worker` or `karta-app` costs no attempt: what was at work goes back to the queue, and begins again with the next start. When PostgreSQL stops with them, as at `docker compose restart`, a run can't be handed back: it may begin again only a minute later, as its next attempt.

**When only the network between a worker and PostgreSQL is gone** for more than a minute, another worker takes its job over while the first may still be at work. Both may then work for a while. Only the later attempt can record a result (D-246).
