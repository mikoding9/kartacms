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

**This replaces the database.** Jobs that were running when the backup was made are marked as failed, and you can start them again on the Jobs page.

Try a restore on another machine once, before you need it.

## Upgrade

There is no way back to an older version except a restore, so make a backup first.

If your version is older than 0.13.0, upgrade to 0.16.0 first and start it once. Then go on to the newest.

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

When a release moves to a new major version of PostgreSQL, the old data cannot be opened directly. The changelog says so. Back up with the old version, and restore with the new one.

The [operations document](https://github.com/mikoding9/kartacms/blob/release/docs/operations.md) in the product repository has every option.
