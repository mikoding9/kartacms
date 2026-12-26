---
title: Known limitations
description: "What is missing or limited in the current version."
---

What Karta does not do, or does only in part, so that you can plan for it. The [full list](https://github.com/mikoding9/kartacms/blob/release/docs/status.md#known-limitations-and-open-items) in the product repository has every detail.

## Not in version 1

- Serving WMS or WMTS.
- Map pictures made on the server.
- Tiles in a projection other than Web Mercator.
- Several separate organisations in one installation.
- A Helm chart for Kubernetes.
- Styles in the SLD format.

## Data

- In a registered table, features can be corrected, not added or deleted.
- A replaced or reloaded file removes the edits, photos and PDFs of the layer.
- Excel files are not read. A CSV file that is not UTF-8 is read as Windows-1252. You cannot choose another encoding.
- From KML, only the name, the description and the shape are read.
- One export holds one layer. Remote layers cannot be exported.
- Rasters in NetCDF or HDF are refused, and a raster cannot be loaded from a web address by hand.

## Serving

- Row rules work on live layers only, and cannot refer to the person who is looking.
- Each edit of a published layer builds the whole file again.
- Remote and raster layers have no cached mode.
- The tile cache has no size limit. It empties by age.
- In large published layers of points, tiles far out show only some of the points.
- The OGC API is read only, and cannot sort.

## Maps

- A filter on a map is for display, and does not protect data.
- The legend and the starting view follow the whole layer, not the filter.
- Remote and picture layers have no legend.
- Uploaded fonts do not work on top of a vector basemap.
- Chinese, Japanese and Korean, and scripts such as Devanagari and Khmer, are drawn in a font of the reader's device, whatever font the style names.

- Numbers and charts are added up from the table at each new view. On layers of many millions of rows, the larger charts can take too long and are refused.
- Numbers and charts of a published layer come from its table, which can be newer than the map.
- There is no time slider, and no chart of two fields against each other.

## People

- There are four fixed roles. You cannot make your own.
- Someone can be in at most 20 teams, and only admins manage teams.
- One sign-in provider at a time.
- A change of teams can take up to 5 minutes to reach open maps.

## Running it

- The scripts back up the included PostgreSQL only. They do not encrypt or rotate backups.
- The included PostgreSQL, storage and Hatchet do not encrypt their connections. Keep them on one machine or a private network.
- Karta limits sign-in attempts, and nothing else. For other limits, use what stands in front of it.
- Email that cannot be sent is not tried again.
- [Memory](/docs/operate/requirements/#memory) was measured on a Mac with limits, not on a rented server. There are no figures for processor use.
- Before version 1.0.0, a release can change the API. The changelog says how.
