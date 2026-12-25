---
title: Public API
description: "The HTTP API under /pub, which serves public maps, styles and files."
---

What map pages use, at `/pub`: ready styles, icons, fonts and files. The page `/docs/api` on your own Karta has the full reference, and `/pub/openapi.json` is the OpenAPI document.

## Access

Public layers and maps need nothing. For private ones, send a [tile token](/docs/guides/api-keys-and-tile-tokens/#tile-tokens) or an API key, as `Authorization: Bearer`. Where headers are not possible, use `?token=` or `?api_key=`.

If you may not read something, the answer is the same as when it does not exist: `404`.

## Addresses

`<map>` and `<layer>` are slugs: the last part of the address, which you see on the map or layer.

| Address | What you get |
|---|---|
| `/pub/maps/<map>/style.json` | A whole map as a MapLibre style |
| `/pub/maps/<map>/search?q=` | Features of the map that match a text |
| `/pub/layers/<layer>/style.json` | One layer with its style |
| `/pub/layers/<layer>/build.pmtiles` | The file of a published layer |
| `/pub/layers/<layer>/tilejson.json` | The description of a raster with values |
| `/pub/layers/<layer>/items/<id>/attachments` | The photos and PDFs of a feature |
| `/pub/catalogue` | The public maps and layers, if the catalogue is on |
| `/pub/geocode?q=` | Places, if the operator set up a geocoder |

Tiles of vector layers and picture rasters are on the [OGC API](/docs/reference/ogc-api/). Rasters with values and proxied remote layers have their tiles here.

## Styles

Load a style in MapLibre GL JS and it brings everything: the basemap, the layers, icons and fonts. You can add:

- `?basemap=none` to leave out the background;
- `?style=` with the id of a style, for one layer. Without it you get the default.

## Search in the catalogue

`/pub/catalogue` takes `q`, `type` (`map` or `layer`), `keyword`, `sort` (`updated` or `title`), `limit` and `offset`:

```sh
curl "https://maps.example.org/pub/catalogue?q=trees&type=layer"
```

Without a search, a filter or an offset, the answer also has the About text and the featured items. Descriptions come as they were written, in Markdown.
