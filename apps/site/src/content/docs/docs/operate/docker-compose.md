---
title: Deploy with Docker Compose
description: "Run Karta in production on one machine."
---

Run Karta on a server, on one machine. For a trial on your own computer, the [quick start](/docs/quick-start/) is shorter.

## Before you start

- A server with Docker and Compose. See [Requirements](/docs/operate/requirements/).
- **Two host names** that point to it, for example `maps.example.org` for Karta and `files.example.org` for its storage. Browsers upload and download files straight from the storage.
- Ports 80 and 443 open to the internet.

## 1. Get the files

Download the Compose files and scripts of the release. The Karta images come later, from `ghcr.io`.

```sh
curl -LO https://github.com/mikoding9/kartacms/releases/download/vKARTA_RELEASE/kartacms-deploy-KARTA_RELEASE.tar.gz
```

Before you unpack it, [check where it comes from](/docs/operate/check-a-release/). Then:

```sh
tar -xzf kartacms-deploy-KARTA_RELEASE.tar.gz
cd kartacms-KARTA_RELEASE
cp .env.example .env
scripts/fill-secrets.sh
```

The last command gives every password in `.env` a random value of its own, and makes the file readable only for you. It does not print them. Run it before the first start: once there is data, it changes nothing.

## 2. Fill in `.env`

The addresses, with `https://`, without a path and without a slash at the end:

```ini
KARTA_PUBLIC_APP_URL=https://maps.example.org
KARTA_PUBLIC_STORAGE_URL=https://files.example.org
KARTA_STORAGE_CORS_ORIGINS=https://maps.example.org
KARTA_PUBLIC_BIND_ADDRESS=0.0.0.0
```

Your first sign-in, with your own email. `fill-secrets.sh` made the password:

```ini
KARTA_ADMIN_EMAIL=you@example.org
```

No value may still start with `change-me`. Those are public, and Karta does not start with them on a public address. If you use services of your own, `fill-secrets.sh` names the passwords that it left for you.

`fill-secrets.sh` also made `KARTA_SECRETS_KEY`, the key that encrypts stored secrets. Keep a copy of it somewhere safe.

One setting is worth adding now:

```ini
# Where Let's Encrypt writes to about certificates
KARTA_ACME_EMAIL=
```

:::caution
Do not leave an optional setting empty. Fill it in or remove the line: some empty values stop Karta from starting.
:::

The database passwords count when the database is first made. To change one later, or any other secret, follow [the steps in the operations guide](https://github.com/mikoding9/kartacms/blob/release/docs/operations.md#replace-a-secret). They also say what to do [after a leak](https://github.com/mikoding9/kartacms/blob/release/docs/operations.md#after-a-leak).

## 3. Start

```sh
docker compose pull
docker compose up -d hatchet-lite
deploy/hatchet/create-token.sh
docker compose up -d
```

The job queue, Hatchet, starts first, because Karta needs an access token for it. `create-token.sh` waits until Hatchet is ready and writes the token to `.env`. You run it only once.

Caddy, the included web server, gets the HTTPS certificates by itself. It also tells browsers to use only HTTPS for your two host names, for a year. `KARTA_HSTS_SECONDS=0` in `.env` turns that off. Then check:

```sh
docker compose ps
curl -s https://maps.example.org/api/health
```

Sign in with `KARTA_ADMIN_EMAIL` and `KARTA_ADMIN_PASSWORD`. Karta uses these two only while there are no users.

If you set Karta up for someone else, add `KARTA_ADMIN_PASSWORD_TEMPORARY=true` before the first start. That person must then choose their own password when they first sign in. Remove the two admin settings from `.env` afterwards.

## What runs

| Container | What it does |
|---|---|
| Caddy | Receives all visitors, and handles HTTPS |
| `karta-app` | The admin panel, the API and the tiles |
| `karta-worker` | Loads files, builds published layers, makes exports |
| Hatchet Lite | The queue of background jobs |
| PostgreSQL with PostGIS | Your data and Karta's own records |
| RustFS | Files, with the S3 interface |

Only Caddy is reachable from outside. The other ports are bound to `127.0.0.1`.

## Use your own services

`COMPOSE_FILE` in `.env` chooses what runs here. Join several with a colon:

| You have | `COMPOSE_FILE` |
|---|---|
| Nothing yet | `deploy/compose.yaml` |
| Your own S3 | `deploy/compose.external-s3.yaml` |
| Your own PostgreSQL and S3 | `deploy/compose.full.yaml:deploy/compose.hatchet.yaml` |
| Your own PostgreSQL, S3 and Hatchet | `deploy/compose.full.yaml` |
| Your own web server in place of Caddy | `deploy/compose.worker.yaml:deploy/compose.app.yaml`, and the services you need |

- **PostgreSQL:** needs PostGIS. `scripts/db-setup.sh` makes Karta's databases and roles, once. Then set the three [database addresses](/docs/operate/settings/#database). See [which one to choose](#postgresql-here-or-from-a-provider).
- **S3:** set the [storage settings](/docs/operate/settings/#storage). The bucket must allow your Karta address (CORS). `scripts/storage-setup.sh` can make the bucket and set this. For AWS, `KARTA_STORAGE_ENDPOINT` and `KARTA_PUBLIC_STORAGE_URL` are both `https://s3.REGION.amazonaws.com`, without the bucket's name. You then need only one host name, the one for Karta.
- **Hatchet:** set its token and addresses.
- **Your own web server:** it must pass on the `Host` header, and must not limit the size of uploads to the storage.

If your PostgreSQL goes through a pooler in transaction mode, set `KARTA_LISTEN_DATABASE_URL` to an address that reaches it directly.

### PostgreSQL here, or from a provider?

- **One small server:** keep PostgreSQL on it, as `deploy/compose.yaml` and `deploy/compose.external-s3.yaml` do, and run the [backup script](/docs/operate/backup-restore-and-upgrade/) every day. It costs less, and in our test it was faster than the smallest PostgreSQL of Amazon RDS.
- **Important data, or many users:** a provider's PostgreSQL gives you automatic backups, restoring to a point in time, and a standby if you pay for one. Take more than the smallest size, and preferably keep Hatchet's data somewhere else, for example with Hatchet Cloud.

We tested Karta 0.17.0 on an AWS server with 2 GB of memory and files on S3. With PostgreSQL on that server, our set of checks took under 2 minutes. With the data of Karta and Hatchet on Amazon RDS `db.t4g.micro`, it took 9 minutes, and one map tile answered that the server was busy. We haven't tested larger sizes of RDS, or RDS together with Hatchet Cloud.

## Storage keys

`karta-app`, the worker and the backup each have a storage key that may do only what its work needs. If one leaks, the damage is smaller. With the included RustFS, the first start makes these keys from `.env`.

With another storage service, make the keys yourself:

- **AWS and services with the same kind of policies:** use the three [policy files](https://github.com/mikoding9/kartacms/blob/release/deploy/storage). Replace `BUCKET` and `PREFIX` in them. The prefix ends in `/`. They were tested with AWS S3 and with RustFS. In AWS, add each one as a policy of its own (a managed policy) and attach it to a user.
- **Cloudflare R2:** a token works for a whole bucket. It cannot be limited to a folder, or to single actions such as deleting. Give Karta a bucket of its own, and make an "Object Read & Write" token for it.

One key for everything works too: set only `KARTA_STORAGE_ACCESS_KEY` and `KARTA_STORAGE_SECRET_KEY`.

**An older installation** goes on with its one key, and nothing has to change. To give it limited keys, follow [the steps in the operations guide](https://github.com/mikoding9/kartacms/blob/release/docs/operations.md#move-an-existing-install-to-limited-keys).

If a key may not do something that Karta needs, the log says what is missing. For `karta-app`, `/api/health` says it too.

## More than one machine or replica

One `karta-app` does everything by default, and that is enough for one machine. To run several, let some answer requests and others do the background work:

1. Set `KARTA_SERVER_ROLE=api,tiles`.
2. Add `deploy/compose.background.yaml` to `COMPOSE_FILE`.
3. Beside `.env`, make a file `compose.replicas.yaml`, and add it to `COMPOSE_FILE` too:

   ```yaml
   services:
     karta-app:
       scale: 2
       ports: !reset []
   ```

4. Run `docker compose up -d --wait karta-app`, then `docker compose up -d`. Caddy finds both and takes turns.

At least one replica must do the background work. Otherwise schedules, webhooks and clean-up stand still, and admins see a warning.

For more loading and building at once, run more workers: `docker compose up -d --scale karta-worker=2`.

The [deployment document](https://github.com/mikoding9/kartacms/blob/release/docs/architecture/05-deployment.md) in the product repository describes every combination.

## Next

- Set up [backups](/docs/operate/backup-restore-and-upgrade/) before people start to use it.
- Turn on [email](/docs/operate/email/), or [sign-in with existing accounts](/docs/operate/single-sign-on/).
