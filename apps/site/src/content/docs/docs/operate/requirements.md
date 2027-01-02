---
title: Requirements
description: "What Karta needs to run: Docker, PostgreSQL with PostGIS, and S3-compatible storage."
---

What you need before you install Karta. On one machine, Docker is enough: the Compose files start everything else for you.

## A machine with Docker

- **Docker with Compose.** [Docker's own guide](https://docs.docker.com/engine/install/) installs both on a Linux server. Karta is published as container images. You do not need the source code.
- **A 64-bit Intel or AMD processor, or an ARM one.** The images are built for `linux/amd64` and `linux/arm64`.
- **Free disk space:** about 5 GB for Karta's images, and room for your data and the files made from it. Processing a raster needs temporary space of about three times the size of the upload.

## Memory

| On the server | Recommended | Smallest that passed our test |
|---|---|---|
| Everything | 4 GB | 2 GB, with swap |
| Karta's two containers only | 2 GB | 1 GB, with swap |

In the last row, PostgreSQL and storage run somewhere else.

**Don't run everything on 1 GB.** An earlier version was very slow on such a server, and processing a large image failed once. We haven't tried it again on a rented server.

**On a small server, publish your large layers.** Published tiles don't wait for the database, so they stay fast. [How to choose for each layer](/docs/guides/choose-how-a-layer-is-served/).

**Turn swap on.** Swap is disk space that the server uses when its memory is full. Publishing a large layer or processing a large raster needs a lot of memory for a short time. Without swap, those jobs can fail on a small server.

A rented server often has none: `free -h` shows it. To add 2 GB on Ubuntu or Debian, also after a restart:

```sh
sudo fallocate -l 2G /swapfile
sudo chmod 600 /swapfile
sudo mkswap /swapfile
sudo swapon /swapfile
echo '/swapfile none swap sw 0 0' | sudo tee -a /etc/fstab
```

We tested Karta 0.19.0 on rented servers with 2 GB of swap, a layer of 200,000 polygons and a 100-megapixel image. Every job finished, and no map tile failed:

| Work | Everything on 2 GB | Karta on 2 GB, the rest elsewhere | Karta on 1 GB, the rest elsewhere |
|---|---|---|---|
| Load 200,000 polygons | 10 seconds | 19 seconds | 32 seconds |
| Publish them | 2 min 43 s | 2 min 19 s | 3 min 17 s |
| Process the image, with visitors | 1 min 31 s | 2 min 18 s | 2 min 27 s |
| 95% of published tiles within | 0.07 seconds | 0.08 seconds | 0.08 seconds |
| Most memory used | 1.2 GB | 1.1 GB | 0.7 GB, and 0.4 GB of swap |

The first column is a server at Hetzner. The other two are at AWS, with PostgreSQL on Amazon RDS (2 GB) and the files on S3. Their processors differ, so compare the columns with care. The times are measured on the server itself, without the way through the internet. Each is one run, with one large job at a time.

Larger data needs more memory. [The full results and the method](https://github.com/mikoding9/kartacms/blob/main/docs/benchmarks.md) are in the repository.

## Two services

Karta's own two containers need two services. The Compose files include both, or you can use your own.

| Service | What it holds | Included |
|---|---|---|
| **PostgreSQL with PostGIS** | Your tables, uploaded data, Karta's own records and its job queue | PostgreSQL 18 with PostGIS 3.6 |
| **S3-compatible storage** | Uploads, published layers, exports, icons and fonts | RustFS |

If you use your own:

- **PostgreSQL** must have PostGIS available. You create Karta's database roles once, with a script that comes with Karta.
- **Storage** needs a bucket, its keys, and rules (CORS) that let browsers read from it.

The job queue is not a service of its own. Karta uses [Workhorse](https://github.com/stablemates/workhorse), an open-source library (Apache-2.0) that keeps the jobs in the same PostgreSQL. There is nothing to install or set up for it.

Karta is tested with the included versions. No oldest supported version of PostgreSQL or PostGIS has been set.

Karta never needs a database superuser while it runs.

## Two web addresses

For a server that other people reach, you need:

- **Two host names**, one for Karta and one for the storage. Browsers upload and download large files straight from the storage. If you use a provider's S3, its address takes the place of the second name.
- **Ports 80 and 443** open to the internet. The included web server, Caddy, then gets the HTTPS certificates by itself.

You can also put Karta behind a proxy of your own.

## Access to the internet

Karta itself runs without it, but some parts need a way out:

- The default basemap comes from OpenFreeMap. Your visitors' browsers load it directly. Without internet access, layers show without a background until you add a basemap of your own.
- Remote layers through the proxy, layers that reload from a web address, and webhooks connect to the addresses you give them.

## Tables you want to register

- A geometry column with a known coordinate system (SRID).
- A primary key of one column. A view has no primary key, so you name a column with unique values.
- Read access for Karta. The owner of the database grants it. Karta never grants itself access, and never changes the structure of the table.

## Optional

| To have | You need |
|---|---|
| Invitations and password resets by email | A mail server (SMTP) |
| Sign-in with your organisation's accounts | An OpenID Connect provider, such as Keycloak, Entra ID or Google Workspace, or GitHub or another OAuth 2.0 provider |
| Place search in the map viewer | A geocoder: a service that turns a place name into a location |
| Metrics | Prometheus |

Next: [Install with Docker Compose](/docs/operate/docker-compose/).
