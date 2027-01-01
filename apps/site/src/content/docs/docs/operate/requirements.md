---
title: Requirements
description: "What Karta needs to run: Docker, PostgreSQL with PostGIS, S3-compatible storage and Hatchet."
---

What you need before you install Karta. On one machine, Docker is enough: the Compose files start everything else for you.

## A machine with Docker

- **Docker with Compose.** Karta is published as container images. You do not need the source code.
- **A 64-bit Intel or AMD processor, or an ARM one.** The images are built for `linux/amd64` and `linux/arm64`.
- **Free disk space:** about 5 GB for Karta's images, and room for your data and the files made from it. Processing a raster needs temporary space of about three times the size of the upload.

## Memory

| On the server | Recommended | Smallest that passed our test |
|---|---|---|
| Everything | 4 GB | 2 GB, with swap |
| Karta's two containers and Hatchet Lite | 2 GB | 1 GB, with swap |
| Karta's two containers only | 2 GB | 1 GB, with swap |

In the last two rows, PostgreSQL and storage run somewhere else.

**Don't run everything on 1 GB.** We tried it on a rented server, with only the files elsewhere. Karta started and passed our checks, but publishing a large layer took 11 minutes, and processing a large image failed once.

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

We tested with two processor cores, a layer of 200,000 polygons and a 100-megapixel image: every row on a Mac with memory limits (Karta 0.7.0), and some setups on rented AWS servers with the files on S3 (Karta 0.17.0). On the AWS server with 2 GB, every job finished:

| Work | 2 GB | 1 GB |
|---|---|---|
| Load 200,000 polygons | 18 seconds | 33 seconds to 3 minutes |
| Publish them | 3 minutes | 11 minutes |
| Process the image, with visitors | 2 and a half minutes | 12 minutes, and failed once |
| 95% of published tiles within | 0.08 seconds | 0.21 seconds |

Larger data needs more memory. [The full results and the method](https://github.com/mikoding9/kartacms/blob/release/docs/benchmarks.md) are in the repository.

## Three services

Karta's own two containers need three services. The Compose files include all three, or you can use your own.

| Service | What it holds | Included |
|---|---|---|
| **PostgreSQL with PostGIS** | Your tables, uploaded data, and Karta's own records | PostgreSQL 18 with PostGIS 3.6 |
| **S3-compatible storage** | Uploads, published layers, exports, icons and fonts | RustFS |
| **Hatchet** | The queue of background jobs | Hatchet Lite |

If you use your own:

- **PostgreSQL** must have PostGIS available. You create Karta's database roles once, with a script that comes with Karta.
- **Storage** needs a bucket, its keys, and rules (CORS) that let browsers read from it.
- **Hatchet** needs an access token from its dashboard.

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
