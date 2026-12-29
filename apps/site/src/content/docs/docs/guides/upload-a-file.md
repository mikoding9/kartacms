---
title: Upload a file
description: "Turn a GeoPackage, GeoJSON, FlatGeobuf, zipped Shapefile, CSV, KML or KMZ file into a layer."
---

Turn a file with points, lines or polygons into a layer. Admins and publishers can upload. For images and elevation data, see [Upload a raster](/docs/guides/upload-a-raster/).

## Upload it

1. Go to **Layers**, choose **Add layer**, then **Upload a file**.
2. Drop the file or choose it. The [supported formats](/docs/reference/supported-formats/) are GeoPackage, GeoJSON, FlatGeobuf, zipped Shapefile, CSV, KML and KMZ.
3. Choose the **team**. A publisher picks one of their own teams. An admin can pick any team, or none.
4. Start the upload and wait for the job to finish. You can leave the page: the bell tells you when it is done.

The file goes straight from your browser to the storage. The largest file is 2 GB, unless the operator changed it.

![The Add layer page with Upload a file chosen: a team to pick, and a place to drop a file.](../../../../assets/screens/screen-add-file.webp)

## What you get

- **One layer for each table in the file.** A GeoPackage with three tables gives three layers. In KML, each folder is a table.
- **The layers are private.** The team can read, export and edit them, and its publishers manage them.
- **Karta keeps the original file.** Whoever manages the layer can download it again, on the layer or under **Files**, in **Uploads**.

## Delete a layer and its file

**Delete layer** is in the layer's **More actions** menu. The data loaded from the file goes with the layer.

- **The file goes too.** The box **Also delete the uploaded file** is ticked. Untick it to keep the file under **Files**, in **Uploads**.
- **A file that another layer came from stays.** The box is then off, and names the other layers.
- **A kept file counts** against your storage limit, and against that of the whole installation, where the operator set one.

## Files that no layer uses

A file can stay behind without a layer: you kept it when you deleted its layer, or its load failed.

1. Open **Files**, then **Uploads**. The column **Used by** names the layers that use each file, and says **Nothing** for a file that no layer uses.
2. Choose **No layer uses it** in the filter **Used by**. The line above the list says how many there are, how much they hold, and how much of that counts for you. Deleting a file that someone else uploaded makes room for them, not for you.
3. Delete one with the delete button at the end of its row, or tick several and choose **Delete**. Karta asks first, with the number of files and their size. Ticked files that are still in use are named and kept.

The page also says how much of your storage such files hold. The operator can have Karta delete them by itself after a number of days ([Settings](/docs/operate/settings/), `KARTA_UNUSED_UPLOAD_DAYS`). The page then says after how many days.

After a layer's data was [replaced](/docs/guides/replace-a-layers-data/), the file before the present one says **Earlier file of** and the layer's name. Karta keeps it on purpose, so it is not listed as a file that no layer uses. You can still delete it by hand.

## Coordinate systems

Karta keeps the coordinate system of the file and converts for the map. A Shapefile needs its `.prj` file inside the zip. A file that does not say which system it uses is refused, except GeoJSON, which is always longitude and latitude (WGS84).

## CSV files

A CSV file needs its position in one of these forms. Upper and lower case do not matter:

| Columns | Names Karta looks for |
|---|---|
| Two columns | `lon`, `lng`, `long`, `x` or `easting`, with `lat`, `y` or `northing` |
| One column with shapes as WKT text | `wkt`, `geom` or `the_geom` |

- The coordinates are read as longitude and latitude. If yours use another system, choose it in the upload form.
- Rows without a position are left out, and the job says how many.
- Save an Excel file as CSV first. UTF-8 is best (in Excel: "CSV UTF-8").
- A file that is not UTF-8 is read as Windows-1252, the encoding Excel uses for western languages, and the job says so. If letters look wrong on the map, save the file as UTF-8 and upload it again.

## KML files

Karta keeps the name and description of each placemark. Its colours, extra data and heights are not read, and links to other files are not followed.

## If the job fails

The job's page says why, in words. Common reasons are a missing coordinate system, a CSV without position columns, and coordinates that do not fit the chosen system. Fix the file and upload it again.

## Next

- [Style the layer](/docs/guides/style-a-layer/).
- [Set up its fields](/docs/guides/fields-and-rules/), so popups are easy to read.
- [Replace its data](/docs/guides/replace-a-layers-data/) when you have a newer file.
