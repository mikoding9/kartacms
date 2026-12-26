---
title: Style a layer
description: "Edit a layer's MapLibre styles in the browser, with your own icons and fonts."
---

Choose the colours, labels and icons of a layer, on its **Styles** tab. Admins can change styles, and publishers whose team manages the layer. Everyone who can see the layer can look at them.

## Several styles

A layer can have several styles, for example one for print colours and one for a dark background. One is the default. Each map can pick another.

You can add, duplicate, rename and delete styles. A style that maps use can be deleted too: those maps then use the default.

## The visual editor

Choose how the features get their colour:

- **One colour** for everything. Points can have an icon instead of a circle.
- **Categories:** a colour for each value, such as cafe and bakery. Up to 12 values get their own colour, and the rest share one.
- **Classes:** a numeric field cut into 2 to 10 steps with a colour ramp. The steps are equally wide, or hold about the same number of features.

Then set the line width and the outline, and turn on labels if you want them. The preview shows the change at once, but nothing is saved until you choose **Save**.

![The Styles tab of a layer. On the left, colours for three kinds of city. On the right, a map with the cities in those colours.](../../../../assets/screens/screen-styles.webp)

## Size from a field

Circles and lines can show a number by their size, such as the strength of an earthquake or the traffic on a road. Under **Size**, turn on **Size from a field** and choose a numeric field. Then set the smallest and the largest size.

Karta reads the smallest and the largest value from the data. You can change both under **Value drawn smallest** and **Value drawn largest**, for example to keep one very large value from making all the others tiny. A value outside the two is drawn like the nearest one. A feature without a value is drawn at the smallest size.

- Circles are sized by area: a value halfway between the two ends gets a circle with about half the area of the largest one. This is how the eye compares circles.
- Line width is in proportion to the value.
- Small circles are drawn over large ones, so you can still see and click them.

Size works together with every way of colouring. Icons and polygons have no size from a field.

## Grow when zooming in

A size that looks right on a map of a country is often too small on a map of a street. Under **Size**, turn on **Grow when zooming in**. Choose the zoom where growing starts, the zoom where it ends, and how many times as large everything is there. Up to the first zoom the sizes are as you set them. Between the two they grow evenly.

It applies to circles, line widths, outlines and icons, and to sizes from a field as well.

## Legend

Karta makes the legend from the style, so it always matches the map. You can give it a title, write a clearer label for each row, or hide it.

When size comes from a field, the legend shows three circles or lines from small to large, each with its value.

## The JSON editor

Karta stores styles in the format of [MapLibre](https://maplibre.org/maplibre-style-spec/). In **JSON** mode you can write anything that format allows for the layer.

A style you change by hand can no longer be opened in the visual editor. Karta says so before it saves.

## Icons and fonts

Admins manage them under **Assets**:

- **Icons:** upload SVG files, at most 256 KB each. They belong to a set. In most sets the style can choose the icon's colour.
- **Fonts:** three Noto Sans fonts are included. You can upload TTF and OTF files, at most 20 MB each. The page shows a sample of any text you type, and says which characters a font lacks. An uploaded font does not work on top of a vector basemap, because such a basemap brings fonts of its own. Chinese, Japanese and Korean, and scripts such as Devanagari and Khmer, always use a font of the reader's own device.

## Rasters

A raster has its own editor: opacity, brightness, contrast and colour for pictures, and a colour ramp for numbers. See [Upload a raster](/docs/guides/upload-a-raster/#style-a-data-raster).
