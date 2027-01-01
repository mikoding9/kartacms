---
title: Use Karta layers in other software
description: "Open Karta layers in MapLibre, QGIS and other clients."
---

Read your layers in QGIS, in a web page, or in any program that speaks the OGC APIs. In the examples, replace `https://maps.example.org` with the address of your Karta.

Public layers need no key. For private ones, make a [personal API key](/docs/guides/api-keys-and-tile-tokens/) with **Read** access.

## QGIS: the features themselves

You get the real shapes and values, to analyse or save.

1. Choose **Layer**, **Add Layer**, then **Add WFS / OGC API - Features Layer**.
2. Make a new connection. Its URL is `https://maps.example.org/ogc`, and its version is **OGC API - Features**.
3. For private layers, add an authentication of the type **API Header**. The header's name is `Authorization`, and its value is `Bearer`, a space, and your key.
4. Connect, and choose the layers.

QGIS can filter on the server, so it does not have to load a whole layer. It only reads: changes are made in Karta.

## QGIS: a fast background

Vector tiles are quicker for large layers, and can carry the layer's style.

1. In the **Browser** panel, right-click **Vector Tiles** and choose **New Generic Connection**.
2. Enter the tile address:

   ```text
   https://maps.example.org/ogc/collections/<layer>/tiles/WebMercatorQuad/{z}/{y}/{x}
   ```

3. Enter the style address, so it looks as it does in Karta:

   ```text
   https://maps.example.org/pub/layers/<layer>/style.json
   ```

`<layer>` is the layer's slug. Note the order: `{y}` comes before `{x}`. For an uploaded picture raster, use **XYZ Tiles** and `/map/tiles/` in place of `/tiles/`.

If the catalogue is on, each public layer's page has these addresses ready to copy.

## A web page with MapLibre

Karta gives a whole map, or one layer, as a style that MapLibre GL JS can load:

```html
<div id="map" style="height: 500px"></div>
<script type="module">
  // Load MapLibre GL JS and its CSS first.
  const map = new maplibregl.Map({
    container: "map",
    style: "https://maps.example.org/pub/maps/city-trees/style.json",
  });
</script>
```

For one layer, use `/pub/layers/<layer>/style.json`. Add `?basemap=none` to leave out the background.

If you do not need your own code, [embed the map](/docs/guides/share-a-map/#put-it-in-a-web-page).

## A script

```sh
curl "https://maps.example.org/ogc/collections/cafes/items?limit=10&filter=seats>20"
```

A layer that is private, but is on a public map, needs no key when you name the map: add `&map=` and the map's slug, for example `&map=city-trees`. Without it, the answer is `404`.

The answer is GeoJSON. The [OGC API page](/docs/reference/ogc-api/) lists what you can ask for.

## Programs that read PMTiles

A [published](/docs/guides/choose-how-a-layer-is-served/#published) layer is one file at `https://maps.example.org/pub/layers/<layer>/build.pmtiles`. The address stays the same after a rebuild.

## Not available

Karta does not serve WMS or WMTS, and its OGC API is read only.
