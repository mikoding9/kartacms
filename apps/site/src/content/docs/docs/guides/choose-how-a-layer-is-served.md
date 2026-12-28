---
title: Choose live, cached or published
description: "Pick how a layer's tiles are made, and switch from one way to another."
---

Choose if a layer's tiles are made on request, kept for a while, or built ahead of time. This is the layer's **mode**. You set it on the layer's **Publishing** tab. Admins can, and publishers whose team manages the layer.

## Which one?

| | Live | Cached | Published |
|---|---|---|---|
| **Tiles come from** | The database, each time | A stored copy, once made | One file, built ahead |
| **Changes made in Karta show** | At once | At once | After an automatic rebuild |
| **Changes made elsewhere show** | At once | When the copy is too old, or after a refresh | After a rebuild |
| **Row rules** | Yes | No | No |
| **Load on the database** | Every request | First request only | None for tiles |

Start with **live**. It is the default, and always right. Move to **cached** when a layer is slow or many people look at it. Choose **published** for data that rarely changes and has many visitors.

A map can mix layers of all three modes.

### Large layers

A large live layer is slow when you see it whole, because each tile then holds a large part of its features. A very large one, such as millions of polygons, shows nothing until you zoom in: the tile takes longer than Karta allows. Zoomed in, it is fast.

Karta tells you when a live layer's table is larger than about 32 MB, which is some 100,000 polygons or several times as many points. The layer's page, the job of its upload and the map editor then offer **Publish this layer**. This starts the build described under [Published](#published) with the usual maximum zoom, and the layer is served as before until the build is done. A build of a very large layer takes some minutes. If the layer has [row rules](#row-rules), Karta sends you to the **Publishing** tab instead, because publishing removes them.

![The Publishing tab, with the modes Live, Cached and Published, and the zoom range.](../../../../assets/screens/screen-publishing.webp)

## Cached

Set the **maximum age**: how long a tile may be used before it is made again. The default is one hour. It can be from one minute to 30 days.

After another program changed the data, choose **Refresh** on the layer to show it sooner. **Clear cached tiles** only frees space.

## Published

1. Choose **Published**.
2. Set **Build tiles up to zoom**. 14 is enough for most layers. Maps can zoom in further and enlarge the last tiles.
3. Choose **Publish**. The layer changes only when the build is done.

To show later changes made by other programs, choose **Rebuild**, or set a [schedule](/docs/guides/keep-a-layer-up-to-date/). The old file keeps working until the new one is ready.

A published layer also has the address of its [PMTiles](https://docs.protomaps.com/pmtiles/) file, for programs that read that format.

In a large layer of points, tiles far out hold only some of the points. Zoom in to see them all.

## Row rules

A cached tile or a published file is the same for everyone, so it cannot hide rows from a team. If a layer has [row rules](/docs/guides/people-teams-and-permissions/#show-a-team-only-some-rows), only an admin can switch it. The rules are removed, and **each team that had one loses access**, unless the admin gives it the whole layer in the same step. Going back to live does not bring the rules back.

## Zoom range

The zoom range, on the same tab, says at which zoom levels the layer shows.

## Other layers

- An uploaded **raster** is always published.
- A **remote layer** has no mode, because another server makes its tiles.
