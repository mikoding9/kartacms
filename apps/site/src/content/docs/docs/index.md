---
title: What is Karta
description: What Karta does, who it is for, and what it does not do.
---

Karta is an open-source content management system for spatial data: data that has a place on a map. You install it on your own server. Your team then uses it in the browser to turn data into maps, and to share those maps with other people and other software.

## What you do with it

1. **Bring your data.** Register a table that is already in PostGIS, or upload a file. Karta never changes the structure of a table you register.
2. **Style it.** Choose colours, lines, icons and labels, and see the result as you work.
3. **Make a map.** Put layers in order over a basemap.
4. **Share it.** Send a link, put the map in a web page, or give other software an address to read from.

[Concepts](/docs/concepts/) explains the words used here, such as layer and basemap.

## Who it is for

- **Teams that keep data in PostGIS** and want to publish it without writing a server for it. PostGIS is the extension that lets the PostgreSQL database store spatial data.
- **Organisations that publish maps to the public**, with a page where visitors can search them.
- **Developers who need tiles and features** at standard addresses. Tiles are the small squares a web map is made of. Features are the single things on it, such as one road.

You need someone who can run Docker on a server. See [Requirements](/docs/operate/requirements/).

## What it does not do

These are outside version 1:

- Serve WMS or WMTS, the older standards for map images. Karta can show a WMS layer from another server, but does not offer one itself.
- Draw map images on the server. Maps are drawn in the browser.
- Make tiles in a grid other than Web Mercator, the one most web maps use. Your data can be in any coordinate system.
- Add or delete rows in tables that you register. Existing rows can be [corrected](/docs/guides/edit-features/#registered-tables), when the owner of the table and an admin allow it. Data uploaded to Karta can be edited in full.
- Hold several separate organisations in one installation. Inside one organisation, teams keep people's access apart.
- Read or write SLD styles.
- Install through a Helm chart.

Another tool may suit you better: [Which one fits you?](/docs/project/which-one-fits-you/) compares Karta with GeoServer, GeoNode and Martin.

## How finished it is

Karta is before version 1.0.0. Everything planned for version 1 is built, but the API can still change between releases. The [changelog](/docs/project/changelog/) lists what changed, and the [roadmap](/docs/project/roadmap/) says what comes next.
