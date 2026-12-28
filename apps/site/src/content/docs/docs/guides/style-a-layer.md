---
title: Style a layer
description: "Set colours, labels, lines, raised shapes and heat maps for a layer in the browser, with your own icons and fonts."
---

Choose the colours, labels and icons of a layer, on its **Styles** tab. Admins can change styles, and publishers whose team manages the layer. Everyone who can see the layer can look at them.

## Several styles

A layer can have several styles, for example one for print colours and one for a dark background. One is the default. Each map can pick another.

You can add, duplicate, rename and delete styles. A style that maps use can be deleted too: those maps then use the default.

## The visual editor

Choose how the features get their colour:

- **One colour** for everything. Points can have an icon instead of a circle.
- **Categories:** a colour for each value, such as cafe and bakery. Up to 50 values get their own colour, and the rest share one. **Change the order** sets the order in the legend.
- **Classes:** a numeric field cut into 2 to 10 steps with a colour ramp. The steps are equally wide, hold about the same number of features, or have edges that you type. Turn on **Smooth** to let the colour run evenly instead of in steps.

You can change any colour by hand. It stays with its class when you choose another ramp. **All colours from the ramp** takes your changes back.

Then set the line width and the outline. The preview shows the change at once, but nothing is saved until you choose **Save style**.

![The Styles tab of a layer. On the left, one colour for capitals and one for other cities. On the right, a map with the cities in those colours, each with a soft glow.](../../../../assets/screens/screen-styles.webp)

## Several drawings

A style can draw the same features more than once. This is how you make a glow under a line, a white edge around a shape, or a ring around a circle.

1. Choose **Add a drawing**. A list shows the drawings; the top one lies on top.
2. Give each one its own colours and sizes.
3. If you want, limit it: **Only some…** chooses which features it draws, and **From zoom** and **Until zoom** when it shows.

A drawing can also hold **Only labels**. With two of them, capitals can have names from zoom 3 and towns from zoom 7. **This drawing in the legend** leaves out a drawing that is only decoration.

A style has 8 drawings at most. The filter of a drawing is for display, like a filter on a map: it does not keep rows from people.

## Labels

Turn on **Show labels** and choose a field. Then set the font, size and colour, and where the label stands: above, below, beside or in the middle.

Under **More for labels**:

- **Second line** adds another field in smaller letters.
- **Which label wins** decides where there is no room for all, for example the city with the most people.
- **May overlap others** draws every label, also where they cover each other.

## Lines and outlines

Lines and the outlines of polygons can be solid, dashed or dotted, or have lengths that you type. You can also choose:

- **Ends** and **Corners:** flat, round or square ends, and sharp, round or bevelled corners;
- **Blur:** soft edges, for a glow;
- **Offset:** draws a line beside its own place, for example two bus lines in one street.

Under **Draw order** you choose which features lie on top: those with small or with large values of a field.

## Raised shapes

For polygons, **What it draws** offers **Raised shapes**, such as buildings. The height is the same for all, or comes from a field. When the field counts storeys, multiply it, for example by 3.

Heights show only on a tilted map. Tilt the preview to check them. On the map, tilt it and choose **Use current view**, so that visitors see them too.

## Heat maps

For points, **What it draws** offers **Heat map**. It shows where points are many. Set the radius, the strength and the colours. A field can give each point a weight, such as the strength of an earthquake.

Nobody can click one point in a heat map. Under **Close by**, **Show circles from zoom** ends the heat map at that zoom and draws the points themselves from there.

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

After a change by hand, the visual editor opens the style again if it can read it: several drawings of one colour each, with their names, filters and zooms. It cannot read back colours or sizes that come from a field. Then the style can only be edited as JSON. Karta says so, with the reason, before it saves.

## Icons and fonts

Admins manage them under **Assets**:

- **Icons:** upload SVG files, at most 256 KB each. They belong to a set. In most sets the style can choose the icon's colour.
- **Fonts:** three Noto Sans fonts are included. You can upload TTF and OTF files, at most 20 MB each. The page shows a sample of any text you type, and says which characters a font lacks. An uploaded font does not work on top of a vector basemap, because such a basemap brings fonts of its own. Chinese, Japanese and Korean, and scripts such as Devanagari and Khmer, always use a font of the reader's own device.

## Rasters

A raster has its own editor: opacity, brightness, contrast and colour for pictures, and a colour ramp for numbers. See [Upload a raster](/docs/guides/upload-a-raster/#style-a-data-raster).
