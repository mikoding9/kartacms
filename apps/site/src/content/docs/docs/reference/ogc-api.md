---
title: OGC API
description: "The standard APIs under /ogc: tiles, features and styles."
---

Standard addresses for your layers, at `/ogc`, for QGIS and other software. Karta follows OGC API – Tiles and OGC API – Features. Each change to Karta is checked with the official test suites, with one known exception that is a fault in the suite.

It is read only. `/ogc/api` is the OpenAPI document of your own Karta.

## Access

Public layers need nothing. For private ones, send an [API key](/docs/guides/api-keys-and-tile-tokens/) or a tile token as `Authorization: Bearer`, or as `?api_key=` or `?token=`. The list shows only what you may read. Row rules count here too.

A public map also opens its private layers. Add `?map=` and the map's slug to the layer's address, and no key is needed:

```sh
curl "https://maps.example.org/ogc/collections/cafes/items?map=city-trees&limit=10"
```

This works for every address of a layer below. Without `?map=`, a private layer answers `404`. It is not in the list of layers either way.

## Addresses

`<layer>` is the layer's slug.

| Address | What you get |
|---|---|
| `/ogc` | The start page, with links |
| `/ogc/conformance` | The parts of the standards that Karta follows |
| `/ogc/collections` | The layers you may read |
| `/ogc/collections/<layer>/items` | Features, as GeoJSON |
| `/ogc/collections/<layer>/items/<id>` | One feature |
| `/ogc/collections/<layer>/queryables` | The fields you can filter on |
| `/ogc/collections/<layer>/tiles/WebMercatorQuad/{z}/{y}/{x}` | Vector tiles |
| `/ogc/collections/<layer>/map/tiles/WebMercatorQuad/{z}/{y}/{x}` | Picture tiles of an uploaded raster |
| `/ogc/collections/<layer>/styles` | The layer's styles |

In the tile addresses, the row `{y}` comes before the column `{x}`. Web Mercator is the only tile grid.

A public layer that no admin lists is in `/ogc/collections` only for people who have rights on it. Its own address works for everyone.

Remote layers, and rasters with values, are not in this list. They are under [`/pub`](/docs/reference/public-api/).

## Ask for features

| Parameter | What it does |
|---|---|
| `limit` | How many in one answer. At most 10,000, unless the operator changed it. A page of large shapes may hold fewer: follow its `next` link |
| `bbox` | Only inside a box: west, south, east, north |
| `datetime` | Only in a period, if the layer has a time attribute |
| `filter` | Only what matches, in the language CQL2 |
| `crs` | The coordinate system of the answer. `bbox-crs` and `filter-crs` do the same for what you send |
| A field's name | Only where the field has this value, such as `kind=cafe` |

For the next page, follow the link with `"rel": "next"` in the answer. Do not build it yourself.

```sh
curl -G https://maps.example.org/ogc/collections/cafes/items \
  --data-urlencode "limit=100" \
  --data-urlencode "filter=kind = 'cafe' AND seats > 20"
```

## Filters

`filter` takes CQL2 as text. For JSON, add `filter-lang=cql2-json`. You can use:

- comparisons with a fixed value: `=`, `<>`, `<`, `>`, `<=`, `>=`;
- `AND`, `OR`, `NOT`, `IS NULL`, `LIKE`, `BETWEEN`, `IN`;
- `S_INTERSECTS`, with a shape or a box.

Functions, sums and comparing two fields are not supported. There is no sorting.

A filter can only narrow what you may read. It never shows more.
