---
title: Quick start
description: "Run Karta on your own machine and sign in."
---

Run Karta on your own computer and sign in. You need Docker with Compose, and nothing else.

This setup is for trying Karta. It uses plain HTTP and addresses that work only on your machine. For a server that other people reach, follow [Install with Docker Compose](/docs/operate/docker-compose/).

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
```

Open `.env` in a text editor and replace every value that starts with `change-me`. Two of them are your first sign-in:

```ini
KARTA_ADMIN_EMAIL=you@example.org
KARTA_ADMIN_PASSWORD=a-long-password
```

`openssl rand -hex 24` makes a good random value for the others. `HATCHET_ADMIN_PASSWORD` must also have a capital letter, so add one to it. It can have at most 64 characters.

Set this too, so that only your own computer can reach Karta:

```ini
KARTA_PUBLIC_BIND_ADDRESS=127.0.0.1
```

Leave the other addresses as they are. They point to `app.localhost` and `storage.localhost` on your own computer.

## 3. Start it

```sh
docker compose pull
docker compose up -d hatchet-lite
deploy/hatchet/create-token.sh
docker compose up -d
```

The second command starts the job queue, Hatchet, with its database. The third gives Karta an access token for it, and you run it only once. If it fails, Hatchet is still starting: wait a few seconds and run it again. The last command starts the rest.

:::note
Karta uses ports 80 and 443. If another program holds one of them, stop that program first.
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

## Stop or remove it

`docker compose stop` stops Karta and keeps everything. `docker compose down --volumes` removes it **with all its data**.
