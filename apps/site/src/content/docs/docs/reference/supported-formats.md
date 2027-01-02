---
title: Supported formats
description: "Every upload, export and raster format, in one table."
---

What Karta reads and writes.

## Upload: vector

| Format | Files | Good to know |
|---|---|---|
| GeoPackage | `.gpkg` | Each table becomes a layer. Brings [styles from QGIS](/docs/guides/upload-a-file/#styles-from-qgis) |
| GeoJSON | `.geojson`, `.json` | Always WGS84 |
| FlatGeobuf | `.fgb` | |
| Shapefile | `.zip` | Zip all its parts, with the `.prj` if you have it |
| CSV | `.csv` | Needs [position columns](/docs/guides/upload-a-file/#csv-files). UTF-8, or else read as Windows-1252 |
| KML | `.kml`, `.kmz` | Each folder becomes a layer. Name and description only |

## Upload: raster

| Format | Files |
|---|---|
| GeoTIFF, also Cloud-Optimized | `.tif`, `.tiff` |
| JPEG 2000 | `.jp2` |
| Erdas Imagine | `.img` |
| ASCII grid | `.asc` |

Each can also be in a `.zip` with its side files.

## Photos and PDFs on features

JPEG, PNG, WebP and PDF. Not HEIC, the format of iPhones.

## Export

GeoPackage, GeoJSON, CSV, Shapefile, FlatGeobuf and KML. Rasters as Cloud-Optimized GeoTIFF. See [Export data](/docs/guides/export-data/).

## Remote sources

Raster tiles (XYZ and TMS), WMS 1.1.1 and 1.3.0, vector tiles, TileJSON and PMTiles. See [Add a remote layer](/docs/guides/add-a-remote-layer/).

## What Karta serves

| For | Format |
|---|---|
| Vector tiles | Mapbox Vector Tiles, in Web Mercator |
| Raster tiles | WebP or PNG |
| Features | GeoJSON |
| Published layers | PMTiles |
| Styles | MapLibre style JSON |

## Icons and fonts

SVG icons, and fonts as TTF or OTF.

## Coordinate systems

Karta reads data in any system that PostGIS knows. If a file doesn't name its system, you [choose it](/docs/guides/upload-a-file/#coordinate-systems). Tiles are always in Web Mercator. The OGC API and exports offer WGS84, Web Mercator and the layer's own system, and exports take any other EPSG code too.
