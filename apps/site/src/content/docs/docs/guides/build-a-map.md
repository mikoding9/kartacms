---
title: Build a map
description: "Put layers in order over a basemap, group and filter them, and set how the map opens."
---

Put layers together over a background and save the result. Everyone who can sign in can make maps of the layers they can read. A new map is private.

## Make a map

1. Go to **Maps** and choose **New map**. Give it a title.
2. Choose **Add layers** and pick what you need. If your data isn't in Karta yet, choose **Upload data** there. When the upload is done, **Back to your map** puts the new layer on it.
3. Put the layers in order. The top of the list is the top of the map.
4. Choose **Save**.

You can leave the map for another page at any time. **Maps** in the menu brings you back to it, with the changes you haven't saved. To see the list of maps, choose **Maps** once more.

## Set up each layer

![The map editor with the Layers drawer open. The layer Earthquakes shows its style, opacity, place, filter and legend.](../../../../assets/screens/screen-map-editor.webp)

For each layer on the map you can choose:

- the **style**: one of the layer's, or **For this map only**, which you change right there;
- the **opacity**;
- if it is **visible** when the map opens;
- where it is **drawn**: above the basemap, under its names, or under its buildings;
- a **filter**, to show only some rows on this map.

These choices belong to the map. The layer itself, and other maps, stay the same.

:::caution
A filter on a map is for display. People who can read the layer can still get the other rows. To keep rows from people, use a [row rule](/docs/guides/people-teams-and-permissions/#show-a-team-only-some-rows).
:::

## Groups

**New group** puts layers under a title. Visitors can fold a group, and switch all its layers on or off at once. A group you leave folded starts folded for them.

## Background

Choose one of the basemaps, or none. **Instance default** follows the choice of your admin, also when that changes later. A new installation has three basemaps from OpenFreeMap. Admins add others under **Assets**, in **Basemaps**, and see each one on a map before they save it.

:::note
A key in the address of a basemap reaches every visitor's browser. Limit that key to your own web address at the provider.
:::

### Colours of the basemap

For a basemap drawn from vector data you can give land, water, roads, buildings, borders and names a colour each, or hide them. For a basemap of pictures you can set brightness, contrast and colour strength. This changes this map only.

### Colour behind the map

**Colour behind the map** shows where nothing is drawn: without a basemap, around a globe, and while the map loads.

### Globe, sky and 3D terrain

Under **Scene**:

- **Globe** makes the map round when it is zoomed out.
- **Sky** shows when the map is tilted.
- **Own light** sets where the light on raised buildings comes from.
- **3D terrain** raises the ground. It needs an [elevation raster](/docs/guides/upload-a-raster/) with heights in metres on the map. The layer can be hidden. A map has a globe or terrain, not both.

## Where the map opens

**Use current view** saves the place, zoom, direction and tilt you see now. **Fit to layers** removes it, so the map opens on the area its layers cover.

## Title, address and description

Under **About** you can change the map's title and description, and its **slug**: the last part of its address. The description can use [Markdown](/docs/guides/public-catalogue/#descriptions). When you change the slug, old links stop working.

## Picture of the map

Lists of maps and the catalogue show a small picture of the map. Karta takes it each time you save. To choose one yourself, open **About** and choose **Use a picture**: a PNG, JPEG or WebP file of at least 320 by 200 pixels. Karta keeps it when you save the map. **Back to the automatic picture** removes it.

## Unsaved changes

Karta keeps your unsaved changes while you work. If you close the page, the editor asks next time if you want to go on with them. Visitors see nothing of it until you choose **Save**. **Preview** opens the visitors' page in a new tab and follows your changes. Only signed-in people who may edit the map can open it.

## Earlier versions

Karta keeps what the map was after each save. **History** lists these versions, newest first, for everyone who may edit the map.

- **View** opens a version as visitors would see it, in a new tab.
- **Restore** saves the map as it was then. Sharing and the address stay as they are. Karta asks first if a private layer would become visible to others. Layers keep the data and the styles they have now: a colour you changed in a layer's own style does not come back. Before a large change to a style, choose **Duplicate** in its menu, and you have the old one to go back to.
- **Name** gives a version a name. A version with a name is kept until you remove the name.
- **Delete this version** removes a version for good. Use it when a text or a picture was saved by mistake. It cannot be undone. The map itself stays as it is.

Versions without a name are deleted after 30 days, but the newest 50 always stay.

To remove a mistake completely, first take it out of the map and save. Then delete each earlier version that still shows it. The version marked **Current** is the map as it is now, so it cannot be deleted. A picture that only a deleted version used is deleted a day later.

## Working with others

If someone else saved the map while you were editing, Karta asks what to do instead of overwriting their work.

## Next

[Design the map's page](/docs/guides/design-a-map/), or [share the map](/docs/guides/share-a-map/).
