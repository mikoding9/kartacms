---
title: Your first map
description: "Register a sample table, style it, put it on a map, and share the link."
---

Upload a file, style it, put it on a map, and share the link. You need a running Karta, for example from the [quick start](/docs/quick-start/).

You sign in as an admin here. A publisher can do all of it too, except make the map public, which their team must allow.

## 1. Make a small file

Save this as `cafes.csv`:

```csv
name,kind,seats,longitude,latitude
Harbour Coffee,cafe,24,4.8952,52.3702
Bridge Bakery,bakery,8,4.8840,52.3676
Corner House,cafe,40,4.9041,52.3731
Mill Bread,bakery,12,4.8897,52.3789
```

You can use a file of your own instead. See the [supported formats](/docs/reference/supported-formats/).

## 2. Add it as a layer

1. Go to **Layers** and choose **Add layer**, then **Upload a file**.
2. Choose `cafes.csv`. Karta reads the position from the `longitude` and `latitude` columns.
3. An admin can choose a team, or none. The team can then read, export and edit the layer.
4. Start the upload. Karta opens the page of the job that loads the file.

When the job is done, it links to the new layer. The layer is private: only you, other admins and the team you chose can see it.

## 3. Give it a style

1. On the layer, open **Styles**.
2. Colour the points by category, with the attribute `kind`. Cafes and bakeries get a colour each.
3. Turn on the labels and choose `name`.
4. Save. The preview shows the result before you do.

## 4. Put it on a map

1. Open the layer's overview and choose **New map with this layer**. The map editor opens.
2. Move the map to where it should start, and choose **Use current view**.
3. Choose a basemap if you want another background.
4. Save.

## 5. Share it

1. Choose **Share** in the map editor.
2. Make the map public. Karta lists the private layers that people will then be able to read through the map. Confirm it.
3. Copy the link and open it in a private browser window, where you are not signed in.

You see the map as your visitors do: with a legend, popups, and tools to measure and to save a picture.

## Next

- [Share a map](/docs/guides/share-a-map/) with a team or with a key, or embed it in a web page.
- [Style a layer](/docs/guides/style-a-layer/) with classes, icons and a legend.
- [Register a PostGIS table](/docs/guides/register-a-postgis-table/), so Karta reads the data where it already is.
