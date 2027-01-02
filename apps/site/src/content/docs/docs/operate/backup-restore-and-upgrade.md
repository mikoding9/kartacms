---
title: Backup, restore and upgrade
description: "Save Karta's data, put it back, and move to a newer version."
---

Keep a copy of your data, put it back, and move to a new version. The commands are for the [Compose setup](/docs/operate/docker-compose/). Run them in the folder that holds `.env`.

## What to back up

| What | Where it is |
|---|---|
| The `karta` database | PostgreSQL |
| All files: uploads, published layers, photos, icons | The storage |
| Your settings and secrets | `.env` |

The queue of background jobs is not in the backup. Karta's own record of each job is.

Stored secrets can only be read with the `KARTA_SECRETS_KEY` they were made with. Keep it safe.

## Back up

```sh
scripts/backup.sh
```

This makes a new folder with all three, in the folder `backups` beside your `.env`. Karta keeps running meanwhile. `--out` chooses another place, which must exist or be one you may make. For every night, add a line to cron:

```text
15 2 * * * cd /srv/kartacms && scripts/backup.sh --out /mnt/backups >>/var/log/karta-backup.log 2>&1
```

:::caution
The backup holds your secrets and all your data. Encrypt it and keep it on another machine. The script does not do that, and does not delete old backups.
:::

The script reads the storage with `KARTA_BACKUP_STORAGE_ACCESS_KEY`. Without it, it uses the key of `karta-app`.

- `--no-env` leaves `.env` out.
- `--karta-only` leaves out your own tables in the same database, if you back those up yourself.

If your PostgreSQL runs elsewhere, the script stops and says so. Use your provider's backups for the database, then copy the storage, in that order.

## Restore

1. Get the files of the **same version** the backup was made with. On a new machine, copy the file `env` from the backup to `.env`.
2. Stop Karta, on every machine that runs a part of it:

   ```sh
   docker compose stop karta-app karta-worker caddy
   ```

   Stop `karta-background` too, if you have one.
3. Restore. It asks you to type `restore`:

   ```sh
   scripts/restore.sh /mnt/backups/karta-backup-20270101T021500Z
   ```

   The script refuses when the storage already holds files, so that you do not overwrite them by mistake. To put a backup back over an installation in use, add `--force`.

4. Start Karta: `docker compose up -d`.

If you had unlocked a registered table for editing, and the backup held that table, it is locked again after the restore. Unlock it again on the layer's page.

**This replaces the database.** Jobs that had not finished when the backup was made are marked as failed about a minute after the start, and you can start them again on the Jobs page.

Try a restore on another machine once, before you need it.

## Upgrade

There is no way back to an older version except a restore, so make a backup first.

If your version is older than 0.13.0, upgrade to 0.16.0 first and start it once. Then go on to the newest.

If it is older than 0.19.0, follow [these steps](#from-0180-or-older-to-0190) instead of the ones below.

1. Read the [changelog](https://github.com/mikoding9/kartacms/blob/main/CHANGELOG.md) for every version between yours and the new one. "Upgrading from" says what you must do.
2. Back up.
3. Download the new version's files, [check them](/docs/operate/check-a-release/), and unpack them over the old ones. Your `.env` stays.
4. Set `KARTA_VERSION` in `.env` to the new version, and add the settings the changelog names.
5. Start it:

   ```sh
   docker compose pull
   docker compose up -d
   ```

   Karta updates its database when it starts. Follow it with `docker compose logs -f karta-app`.
6. Check that `https://<your Karta>/api/health` shows the new version, and that a job still runs.
7. Remove the old version's images. Docker keeps them, and they take up to 1.8 GB. Put the old version's number in place of `<old>`:

   ```sh
   docker image rm ghcr.io/mikoding9/kartacms/karta-app:<old> ghcr.io/mikoding9/kartacms/karta-worker:<old>
   ```

### From 0.18.0 or older to 0.19.0

Version 0.19.0 has no Hatchet any more. Its job queue is in PostgreSQL. This upgrade needs a few steps more, once:

1. Wait until the Jobs page shows no job that is queued or running.
2. Back up: `scripts/backup.sh`. It is the only way back.
3. Stop Karta, on every machine that runs a part of it: `docker compose stop karta-app karta-worker`, and `karta-background` if you have one.
4. Give Karta's database role one right:

   ```sh
   docker compose exec postgres psql -U postgres -d karta -c 'GRANT TEMPORARY ON DATABASE karta TO karta_owner'
   ```

   If your PostgreSQL runs elsewhere, run `scripts/db-setup.sh` again after the next step: only the new version's script gives the right.
5. Put the new files in place, and set `KARTA_VERSION`. If `COMPOSE_FILE` in `.env` names `deploy/compose.hatchet.yaml`, take it out. Then delete Hatchet's old files, which would stay otherwise: `rm -rf deploy/hatchet deploy/compose.hatchet.yaml deploy/compose/compose.hatchet.yaml`.
6. Start it. The last option removes the container of Hatchet:

   ```sh
   docker compose pull
   docker compose up -d --remove-orphans
   ```

Jobs that had not finished are marked as failed after about a minute. Start them again on the Jobs page. Lines in `.env` that begin with `HATCHET_` do no harm. The operations document says [how to remove the rest of Hatchet](https://github.com/mikoding9/kartacms/blob/release/docs/operations.md#from-hatchet-to-the-queue-in-postgresql).

### A new version of PostgreSQL

When a release moves to a new major version of PostgreSQL, the old data cannot be opened directly. The changelog says so. Back up with the old version, and restore with the new one.

The [operations document](https://github.com/mikoding9/kartacms/blob/release/docs/operations.md) in the product repository has every option.
