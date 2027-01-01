---
title: Export data
description: "Save a layer as GeoPackage, GeoJSON, CSV, Shapefile, FlatGeobuf or KML."
---

Download a layer as a file for another program.

## Who can export

Admins can export every layer. Others need a team that **can export** the layer. Any signed-in user can export a public layer. If your team sees only some rows, your file holds only those.

## Make an export

1. Open the layer and choose **Export**.
2. Choose the format and the coordinate system.
3. Narrow it if you want: an area on the map, some rows, or some attributes.
4. Start it. Karta shows an estimate first. If you see only some of the layer's rows, there is none; use **Count exactly**.

On the **Data** tab, **Export these rows** starts with your filters already filled in.

The file waits under **Files**, in **Exports**. It is kept for seven days, unless the operator changed it.

## Formats

| Format | Good to know |
|---|---|
| **GeoPackage** | The default. Keeps the layer's title and description |
| **GeoJSON** | Always longitude and latitude (WGS84) |
| **CSV** | For spreadsheets. Points get two columns, other shapes are written as WKT text. Text that a spreadsheet could run as a formula gets an apostrophe in front: `=1+1` becomes `'=1+1`. For the exact text, choose another format |
| **Shapefile** | A zip. Layers with several kinds of shape give one file for each. At most 2 GB |
| **FlatGeobuf** | Suits large layers |
| **KML** | For Google Earth. Always WGS84 |

An uploaded raster is downloaded as a Cloud-Optimized GeoTIFF, without a job.

## Limits

- One file holds at most 1,000,000 features and 2 GB, unless the operator changed it.
- You can have three exports waiting or running at a time.
- One export holds one layer. A whole map cannot be exported at once.
- Remote layers cannot be exported. Photos and PDFs are not in the file.
- An export stops being available if you lose the right to export the layer.
