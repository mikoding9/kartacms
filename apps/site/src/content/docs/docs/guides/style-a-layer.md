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

## Legend

Karta makes the legend from the style, so it always matches the map. You can give it a title, write a clearer label for each row, or hide it.

## The JSON editor

Karta stores styles in the format of [MapLibre](https://maplibre.org/maplibre-style-spec/). In **JSON** mode you can write anything that format allows for the layer.

A style you change by hand can no longer be opened in the visual editor. Karta says so before it saves.

## Icons and fonts

Admins manage them under **Assets**:

- **Icons:** upload SVG files, at most 256 KB each. They belong to a set. In most sets the style can choose the icon's colour.
- **Fonts:** three Noto Sans fonts are included. You can upload TTF and OTF files, at most 20 MB each. The page shows a sample of any text you type, and says which characters a font lacks. An uploaded font does not work on top of a vector basemap, because such a basemap brings fonts of its own. Chinese, Japanese and Korean, and scripts such as Devanagari and Khmer, always use a font of the reader's own device.

## Rasters

A raster has its own editor: opacity, brightness, contrast and colour for pictures, and a colour ramp for numbers. See [Upload a raster](/docs/guides/upload-a-raster/#style-a-data-raster).
