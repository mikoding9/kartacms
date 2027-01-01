---
title: "Replace a layer's data"
description: "Upload a new file for a layer, and keep its styles, permissions, maps and addresses."
---

Put a newer file in place of a layer's data. The layer keeps its address, styles, permissions and maps. This works for uploaded layers, vector and raster. Admins can do it, and publishers whose team manages the layer.

## Replace it

1. Open the layer and choose **Replace data…** beside its data source.
2. Choose the new file. If it holds several tables, enter the name of the one to use.
3. Start it.

The layer shows the old data until the new data is complete. If something goes wrong, nothing changes. A published layer is built again by itself.

## What must match

- **The kind of shape.** Points stay points, lines stay lines, polygons stay polygons.
- **Columns that something depends on.** If the new file lacks a column that a row rule, the feature id or the time setting uses, Karta refuses. An admin can choose to remove what no longer fits. A team whose row rule goes then loses access to the layer.

If a style uses a column that is gone, Karta replaces the data and tells you which style to fix.

## What is lost

- **Edits made in Karta** to the old data. Export the layer first if you need them. An older edit cannot be restored afterwards.
- **Photos and PDFs** on the features. Karta says how many there are and asks first.

## Go back

The layer lists the files its data came from. To go back, upload the earlier file again.

Karta keeps the present file and the one before it. An older file of the layer is deleted by itself a day after the replace that pushed it out, unless another layer uses it. In **Files**, **Uploads**, these files say **Earlier file of** and the layer's name, and an older one says when it is deleted.

## Do it regularly

- [Let the layer reload](/docs/guides/keep-a-layer-up-to-date/) from a web address on a schedule.
- [Use a script](/docs/guides/load-data-from-a-script/) to send a file.
