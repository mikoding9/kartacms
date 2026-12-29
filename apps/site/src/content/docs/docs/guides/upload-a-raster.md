---
title: Upload a raster
description: "Turn a GeoTIFF, JPEG 2000, ERDAS Imagine or ASCII Grid file into a layer."
---

Turn an aerial photo, a scanned map or an elevation model into a layer.

## Upload it

1. Go to **Layers**, choose **Add layer**, then **Upload a file**.
2. Choose a GeoTIFF, JPEG 2000, Erdas Imagine or ASCII grid file. A zip can hold the file with its side files, such as `.tfw` and `.prj`. Karta then asks if the zip is vector data or a raster.
3. Choose the team, and start the upload.

Processing makes the map tiles ahead of time. A large raster takes a while, and the job's page shows how far it is.

## Three kinds of raster

Karta looks at the file and picks one. Whoever manages the layer can change it with **Reprocess**.

| Kind | What it is | How it looks |
|---|---|---|
| **Imagery** | Colour pictures, and grids with a colour table | As in the file |
| **Data** | One band of numbers, such as height or temperature | Coloured by the style, which you can change at any time |
| **Multiband** | Several bands, such as satellite images | You choose the three bands to show |

## Style a data raster

Open **Styles**. You can choose a colour ramp, set the values where colours change, or use classes. For heights you can add **hillshade**, which draws shadows on the slopes. The preview shows the approximate value under the pointer.

A new colour needs no new processing, because the browser does the colouring.

## Make areas or lines from it

A data raster can become a new layer, such as the land that isn't too steep. [Make a layer from other layers](/docs/guides/make-a-layer-from-other-layers/#a-second-example-land-that-isnt-too-steep) shows how.

## Download it

Anyone who may export the layer can download it as a Cloud-Optimized GeoTIFF, in the Web Mercator projection. Whoever manages the layer can also download the original file.

## Limits

- A raster can have at most 2.5 billion pixels, unless the operator changed it.
- Processing needs free disk space of about three times the file.
- NetCDF, HDF and files that point to other files are refused.
- A raster is always published. It has no live or cached mode, and no row rules.
- Along the edge of areas without data, hillshade can draw a cliff that is not there.
