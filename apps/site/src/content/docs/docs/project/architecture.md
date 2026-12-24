---
title: Architecture
description: The parts Karta is made of, and where to read more.
---

The parts Karta is made of, and where to read more.

Karta has two containers of its own:

- **`karta-app`** serves the admin panel, the APIs and the tiles.
- **`karta-worker`** does the slow work in the background: loading uploaded files, building tile files and making exports.

They need three other services:

- **PostgreSQL with PostGIS** holds your tables, the data from uploaded files, and Karta's own records. PostGIS is the extension that lets PostgreSQL store spatial data.
- **S3-compatible storage** holds files, such as uploads, published layers and exports. The default is RustFS.
- **Hatchet** keeps the queue of background jobs.

The product repository has the details:

- [Architecture documents](https://github.com/mikoding9/kartacms/blob/release/docs/architecture/README.md) describe how the parts work together.
- The [decision log](https://github.com/mikoding9/kartacms/blob/release/docs/decisions/decision-log.md) records each decision and its reason.
