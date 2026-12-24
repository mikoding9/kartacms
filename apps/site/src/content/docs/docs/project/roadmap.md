---
title: Roadmap
description: What is built, what comes before and after version 1.0.0, and what is not planned.
---

What is built, what comes next, and what is not planned. There are no dates here: Karta is maintained by one person.

## Built

Everything planned for version 1 works today:

- **Data:** PostGIS tables, uploaded vector and raster files, remote layers, scheduled reloads, editing and exports.
- **Maps:** styles, icons and fonts, legends and popups, layer groups and filters, a viewer to share or embed, and a public catalogue.
- **Access:** four roles, teams, row rules, API keys, and sign-in with one OpenID Connect provider.
- **Other software:** OGC API – Tiles and OGC API – Features, MapLibre styles, and webhooks.
- **Running it:** Docker Compose setups for one or several machines, backup and restore, and metrics.

The [changelog](/docs/project/changelog/) says which release each part came in.

## Before 1.0.0

The work left is to make what exists more solid. Until 1.0.0 the API can change in any minor release, for example from 0.5 to 0.6. The changelog says how each time.

## After version 1

Ideas for later, with no promise of when.

- Editing tables you register, where the owner of the database allows it for each table.
- Reading and writing SLD styles.
- Your own fonts on top of a vector basemap.
- A Helm chart, for installing on Kubernetes.

## Not planned

- Serving WMS and WMTS. Both need a program that draws maps on the server. If you need them, GeoServer or QGIS Server can read the same database.

## Follow along or suggest something

The full [roadmap](https://github.com/mikoding9/kartacms/blob/release/docs/roadmap.md) in the product repository lists every milestone. It is written for contributors. To suggest a feature, [open an issue](https://github.com/mikoding9/kartacms/issues).
