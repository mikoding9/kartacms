---
title: Roadmap
description: What is built, what comes before and after version 1.0.0, the direction for later versions, and what is not planned.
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

## Version 2 and beyond

This is a direction, not a promise. None of it is built or scheduled, and it can change.

Version 1 publishes spatial data. The later versions work back towards where the data comes from. One idea connects them: every map should be able to answer "where did this come from, and is it still current?"

### Version 2: derive

Make new layers from the ones you have, with **recipes**. A recipe is a saved chain of steps, such as "schools within 2 km of a flood zone". The new layer remembers its recipe. When a source changes, the layer is made again, and the maps that use it stay current.

- Built-in tools for common work, such as buffer, clip, spatial join, slope and contours.
- Recipes you can save, run again and share.
- Custom tools, packaged as containers, that an administrator can add.
- Toolbox packs for a field of work, such as hydrology, energy or forestry.
- Data fetched from a web address on a schedule.

The first trial would be energy siting: finding suitable places for solar, wind and grid projects from layers such as slope, land use, protected areas and distance to the grid.

### Version 3: collect

Bring data in from where it is made.

- Connections to other services, survey forms and sensors.
- Collecting data in the field: forms, offline maps, photos and GPS tracks, with a review before the data goes live. It would start as a web app you can install on a phone.

### Version 4: collaborate

These are the least certain ideas.

- Propose changes to a layer, and review them on the map before accepting them.
- See a map as it was on a past date, and what has changed since.
- Share layers between Karta instances, while each organisation keeps its own data.
- Ask a question in plain language and get a recipe you can read, correct and run again.
- Turn drone photos into a map.
- Write reports whose maps and numbers follow the data.
- Teach with a shared dataset and a recipe that students complete.

## Not planned

- Serving WMS and WMTS. Both need a program that draws maps on the server. If you need them, GeoServer or QGIS Server can read the same database.

## Follow along or suggest something

The full [roadmap](https://github.com/mikoding9/kartacms/blob/release/docs/roadmap.md) in the product repository lists every milestone. It is written for contributors. To suggest a feature, [open an issue](https://github.com/mikoding9/kartacms/issues).
