---
title: Design a map's page
description: "Arrange what visitors see around a map, give it your own look, and choose what a click does."
---

Visitors see a map on Karta's standard page until you design your own. Everything here belongs to one map, and shows to visitors when you choose **Save**.

## Arrange the page

1. Open the map and choose **Layout**.
2. Under **Start with a page**, choose one: **Standard** is the page visitors see now, and **Empty** has only the map. **From another map** brings the design and pictures of a map you can edit.
3. Choose **Add panel**, then **Add a block**: title, text, picture, button, layer list, legend, search, basemap switch, map tools, numbers, charts, filters and more.
4. Click a part on the page to change it, or drag it to another place. After a click, the arrow keys move its panel by one pixel, and by ten with Shift. You can also move everything with the buttons in the list.

![The Layout drawer with the list of panels and blocks, and the page beside it. The page has a bar at the top and a column with a number, a chart and a filter.](../../../../assets/screens/screen-map-layout.webp)

A panel stands in a corner, at the middle of a side, or fills a whole edge. For each panel and block you choose if it shows on wide screens, on phones, and where the map is part of another web page. On phones the panels become one sheet from below.

This is the same page as visitors see it:

![The map as visitors see it: a globe with earthquakes, and beside it a column with text, the number of earthquakes in view, a chart and a filter.](../../../../assets/screens/screen-map-page.webp)

## Add numbers, charts and filters

These blocks work with the rows of a layer on the map. Layers of pictures and remote layers have none.

- **Number** counts rows, or gives the sum, average, smallest or largest of a field. Write the words around it, for example `{value} parks in view`.
- **Chart** shows bars, a pie, a ring, one bar in parts, a histogram or a line over time.
- **Filter** lets visitors choose values, a range of numbers or dates, or switch to the rows where a field is yes. One filter can work on several layers.

Numbers and charts follow what is in view as visitors move the map. Choose **The whole layer** under **Counts** if they should not. A click on a bar or a slice filters the map too, unless you turn that off. The address in the browser keeps the filters, so visitors can send the map as they see it.

A chart takes the colours that its values have on the map. You can give each value another one under **Colours by value**.

The ready-made page **Dashboard** starts with one of each. It prefers fields that you gave a label or kept in the popups.

![A map of earthquakes with a panel beside it: the number in view, bars for the depth, a histogram of the strength and a line by year.](../../../../assets/screens/screen-map-charts.webp)

:::note
Everyone who can open the map sees these totals. They count only rows that the visitor may read, but a total of the whole layer also tells about places that are not in view. Filters help visitors look; they do not protect data.
:::

Karta adds up the rows at each new view. If that takes more than 3 seconds, the block says that it is too much. Count what is in view, or ask whoever runs your Karta to change `KARTA_TOTALS_TIMEOUT_SECONDS`.

## Choose a look

**Look** has colours, borders, corners, shadows, spacing and fonts for the whole page. A panel or a block can differ: choose it in **Layout**. Karta warns you when text is hard to read on its background.

### Your own CSS

If you know CSS, write it under **Own CSS**. It reaches this map's page only. Under **Names of the parts**, click a name to write a rule for it. These names stay the same between versions as far as we can keep them:

| Name | What it is |
| --- | --- |
| `.karta-page` | The whole page. `data-screen` is `desktop` or `phone`; `data-embed` is set inside another web page. |
| `.karta-panel` | A panel. `data-id` is its id. |
| `.karta-panel-plain` | A panel without a background. |
| `.karta-blocks`, `.karta-block` | The blocks of a panel, and one block. |
| `.karta-title`, `.karta-text`, `.karta-legend` | A block of one type. The other types have names like these. |
| `.karta-anchor`, `.karta-dock` | Where panels stand. `data-place` says which place. |
| `.karta-sheet` | The sheet from below, on phones. |
| `.karta-button`, `.karta-tool`, `.karta-view` | Buttons, map tools and saved views. |
| `.karta-number`, `.karta-chart`, `.karta-filter` | Numbers, charts and filters. `.karta-value`, `.karta-bar` and `.karta-slice` are the parts in them. |
| `--karta-series-1` to `--karta-series-6` | The colours of charts, on `.karta-page`. |
| `.karta-popup`, `.karta-hover-label` | A popup, and the label under the pointer. |

```css
.karta-panel {
  letter-spacing: 0.01em;
}
```

Karta leaves out what your CSS may not do, and lists it below the text box:

- **Addresses.** Your CSS can use `data:` addresses and pictures of this page, nothing from other sites and no other address. A picture of this page is one that a picture block shows. Name it by its file name, which **Edit as JSON** in the **⋯** menu shows as `image`, for example `background: url("1b9d6bcd-….png")`.
- **`@import`, `@font-face` and `@property`.** For a font of your own, an admin uploads it under **Assets**, and you choose it in **Look**.

A line with an address that is left out goes as a whole, so write a background colour on a line of its own. Visitors with a browser that doesn't know `@scope` (Chrome before 118, Safari before 17.4, Firefox before 146) see the page without your CSS.

:::caution
Do not hide the map's attribution. Most basemaps may only be used when it can be read.
:::

## Choose what a click does

Under **Interaction**, for each layer:

- a click opens a popup, a panel at the side, or nothing;
- the text can be your own, in [Markdown](/docs/guides/public-catalogue/#descriptions), with values such as `{name}`;
- a label or a highlight can show under the pointer.

## Link to a filtered map

A button can open the map with a filter already on. Set a filter on the map's page, copy the address from the browser, and use it for the button. It works on the same map and on another one.

For the same map, the part from `#filter=` on is enough. It changes the filters in place, also in a map inside another page.

Links in the map's texts and popups work the same way. They can lead to a web address, to a page of your Karta such as `/m/storms`, or to `#filter=…`. For example, `[Only big ones](#filter=…)`.

The address names the filter by its id, which stands in the block's settings. You can give it a name of your own there. Buttons, texts and CSS of this map follow the new name, but links on other pages do not.

## Take visitors to a place

Under **View**, choose **Save the current view** and give the view a name. Show your views with a block, or let a button go to one. The map can open with a flight; visitors who ask their device for less motion do not get it.

You can also limit how far visitors zoom, and keep them **In one area**: the part of the map you see when you choose it.

:::note
Limits guide visitors. They do not protect data: someone can still read what lies outside them.
:::

## Next

[Share the map](/docs/guides/share-a-map/).
