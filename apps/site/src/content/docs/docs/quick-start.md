---
title: Quick start
description: "Run Karta on your own machine and sign in."
---

Run Karta on your own computer and sign in. You need Docker with Compose, and nothing else. [Docker Desktop](https://docs.docker.com/get-started/get-docker/) has both. On a Linux server, install [Docker Engine](https://docs.docker.com/engine/install/), which brings Compose too. The first start downloads about 1.1 GB, which takes about 5 GB on your disk.

This setup is for trying Karta. It uses plain HTTP and addresses that work only on your machine. For a server that other people reach, follow [Install with Docker Compose](/docs/operate/docker-compose/). On a rented server, first [turn swap on](/docs/operate/requirements/#memory): most come without it.

## 1. Get the files

```sh
curl -LO https://github.com/mikoding9/kartacms/releases/download/vKARTA_RELEASE/kartacms-deploy-KARTA_RELEASE.tar.gz
tar -xzf kartacms-deploy-KARTA_RELEASE.tar.gz
cd kartacms-KARTA_RELEASE
```

This is a small folder with the Compose files, their settings and a few scripts. It has no program code: Karta itself comes as ready-made images from GitHub's registry (`ghcr.io`), which Docker downloads in step 3.

## 2. Make your settings

```sh
cp .env.example .env
scripts/fill-secrets.sh
```

The second command gives every password in `.env` a random value. It does not print them.

Open `.env` in a text editor. Your first sign-in is there. Put in your own email, and change the password if you like. It needs at least 12 characters.

```ini
KARTA_ADMIN_EMAIL=you@example.org
KARTA_ADMIN_PASSWORD=...
```

Set this too, so that only your own computer can reach Karta:

```ini
KARTA_PUBLIC_BIND_ADDRESS=127.0.0.1
```

Leave the other addresses as they are. They point to `app.localhost` and `storage.localhost` on your own computer.

## 3. Start it

```sh
docker compose pull
docker compose up -d
```

The first command downloads Karta, and takes a few minutes. The second starts it. At the first start, Karta also sets up its database.

:::note[If a port is already in use]
Docker then says `port is already allocated`. Karta itself uses ports 80 and 443: stop the other program that holds one of them. The services behind it use more ports, which only your own computer reaches. **If you already have PostgreSQL, it probably holds port 5432.** Give Karta's another one in `.env`, and run the command again:

| Port | Setting in `.env` | Used by |
|---|---|---|
| 5432 | `KARTA_POSTGRES_PORT` | PostgreSQL |
| 9000 and 9001 | `KARTA_RUSTFS_PORT` and `KARTA_RUSTFS_CONSOLE_PORT` | Storage |
| 3000 | `KARTA_APP_PORT` | Karta without the web server in front |
:::

## 4. Sign in

Open `http://app.localhost` and sign in with the email and password from your `.env`.

If the page does not open, look at what is running, and at the log:

```sh
docker compose ps
docker compose logs karta-app
```

## Next

- [Make your first map](/docs/your-first-map/).
- [Learn the words Karta uses](/docs/concepts/).

## Stop, start or remove it

Run these in the folder with your `.env`.

- `docker compose stop` stops Karta and keeps everything.
- `docker compose up -d` starts it again. After your computer restarts, Karta starts by itself with Docker, unless you had stopped it.
- `docker compose down --volumes` removes Karta **with all its data, without asking**. Add `--rmi all` to delete the downloaded images too. The folder stays, with your passwords in `.env`: delete it yourself.

To keep your data safe before that, [make a backup](/docs/operate/backup-restore-and-upgrade/).
