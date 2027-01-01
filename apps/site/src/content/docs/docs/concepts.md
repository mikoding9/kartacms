---
title: Concepts
description: Layers, styles, maps and basemaps, the three ways to serve a layer, and who can see what.
---

The words Karta uses, and how the parts fit together.

## Layer

A layer is one set of data on a map, such as roads or parks. It comes from one of three places:

| Source | What Karta does with it | Can you edit it in Karta? |
|---|---|---|
| **A table in PostGIS** that you register | Reads it where it is, and never changes its structure | Corrections only, after its owner and an admin allow it |
| **A file** that you upload | Loads it into the database, in a schema of its own | Yes, if it is vector data |
| **A remote source**, such as a tile server | Shows it on your maps, directly or through Karta's proxy | No |

You can also start with an empty layer and draw its features yourself, or [make a layer from other layers](/docs/guides/make-a-layer-from-other-layers/), such as the schools near a flood zone. Karta makes that one again when its sources change.

There are two kinds of data. **Vector** data is points, lines and polygons, each with values such as a name. One of them is called a **feature**. **Raster** data is a grid of cells, such as an aerial photo or an elevation model.

## Style

A style says how a layer looks: its colours, line widths, icons and labels. Karta uses the style format of MapLibre, an open-source library that draws maps in the browser.

A layer can have several styles, and one of them is the default. A new layer gets a simple one to start from.

## Map and basemap

A map is a list of layers in order, drawn over a **basemap**: the background with streets, water and place names. Each map also stores how it opens, for example the place and the zoom level.

The same layer can be on many maps. Each map chooses which of the layer's styles it uses, and can show only some of its rows.

A map is what you share. It has its own address, and a viewer page that needs no account when the map is public.

## Three ways to serve a layer

A web map asks for its data in small squares called tiles. For each vector layer you choose how its tiles are made. This is the layer's **mode**.

| Mode | Where tiles come from | Good for |
|---|---|---|
| **Live** | Made from the database on every request | Data that changes often |
| **Cached** | Made once, kept, and made again when they reach an age you set or the layer changes in Karta | Data that is read much more often than it changes |
| **Published** | Read from one file in storage, built ahead of time | Data that rarely changes, and heavy traffic |

A new vector layer starts live, and you can switch at any time. A published layer shows changes to a registered table only after you build its file again.

An uploaded raster is always published. A remote layer has no mode, because its tiles are made somewhere else.

## Roles and teams

Two things decide what a person can do. Their **role** says what kind of work they do:

| Role | What it adds |
|---|---|
| **Viewer** | Sees and exports the layers their teams allow, and makes maps of their own |
| **Editor** | Also edits features |
| **Publisher** | Also uploads data for a team, and manages the layers that team looks after |
| **Admin** | Does everything, everywhere, and needs no team |

Their **teams** say which layers and maps they do it with. An Editor in no team edits nothing. Someone in several teams can do whatever any of those teams allows.

A **row rule** narrows this further: a team sees only some rows of a layer, for example those of one district. Row rules work on live layers only. A cached tile or a published file is the same for everyone, so it cannot hide rows. If an admin switches a layer with row rules to another mode, Karta removes the rules. The teams that had them lose access, unless the admin gives them the whole layer.

## Private and public

New layers and new maps are private. A map can be shared in three ways:

- **Public:** anyone with the link can open it.
- **With a team:** its members open it with their own accounts.
- **With a key:** other software or a web page reads it with an API key.

Sharing a map also lets people read the layers on it, but only through that map. A publisher can share only what their team already allows. An admin sees which layers a share opens before confirming it.

## Keys and tokens

An **API key** lets a script or a web page use Karta without a password. A **tile token** is a short-lived pass that a map uses to load its tiles. It stops working after a few minutes, and the map gets a new one.

## Jobs

Slow work, such as loading a file or building a published layer, runs in the background as a **job**. The Jobs page shows how far each one is, and why it failed if it did.
