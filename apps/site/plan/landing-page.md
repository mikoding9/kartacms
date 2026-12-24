# Landing page: draft copy

**A record of the first draft, written for 0.2.0.** The words now live in `src/pages/index.astro`; edit them there.

A first draft for the owner to edit. Every claim here is taken from the product repository's `README.md` at version 0.2.0. Section order is a suggestion.

Notes for whoever builds it:

- The name in headings and text is "Karta". The HTML title and meta description use "kartaCMS".
- Screenshots are placeholders until they are taken from a running instance.
- Nothing here mentions users, customers, speed figures or other products. Do not add any.

## Page title and description

- **Title:** kartaCMS: an open-source CMS for publishing spatial data
- **Description:** kartaCMS turns PostGIS tables and uploaded files into styled maps, vector tiles and standard OGC APIs. Open source, self-hosted.

## 1. Hero

**Headline (pick one):**

- A. Publish your spatial data.
- B. From a PostGIS table to a shared map.
- C. The open-source CMS for maps and spatial data.

**Text under it:** Karta is an open-source content management system for spatial data. Register a PostGIS table or upload a file, style it in the browser, put it on a map, and share it through standard APIs.

**Buttons:** "Get started" (to the quick start) and "View on GitHub".

**Small line under the buttons:** Version 0.2.0. Open source under AGPL-3.0. Runs on your own server.

**Image:** screenshot of the map editor. Placeholder until taken.

## 2. How it works, in four steps

1. **Bring your data.** Register an existing PostGIS table without changing it, or upload GeoPackage, GeoJSON, FlatGeobuf, Shapefile, CSV, KML or a raster.
2. **Style it.** Edit MapLibre styles in the browser, with your own icons and fonts.
3. **Make a map.** Put layers in order over a basemap.
4. **Share it.** Send a link, embed the viewer, or connect other software through standard APIs.

## 3. Three ways to serve a layer

A short table. This is the part that sets Karta apart, so keep it concrete.

| Mode | What happens | Good for |
|---|---|---|
| Live | Tiles are made from PostGIS on each request | Data that changes often |
| Cached | Tiles are kept after first use and rebuilt when the data changes | Data that changes sometimes |
| Published | One PMTiles file, served from object storage | Data that rarely changes, and heavy traffic |

One line under it: every new layer starts live, and you can switch later.

## 4. Built on open standards

Short text: what you publish with Karta can be read by software you already use.

- OGC API – Tiles and OGC API – Features, checked against the official OGC test suites
- MapLibre styles, sprites and glyphs
- TileJSON, PMTiles and Cloud Optimized GeoTIFF

## 5. What else is included

A grid of short cards, one line each:

- **Access control.** Users, roles, layer permissions, and row rules that limit which features a role can see.
- **API keys.** For scripts and websites, exchanged for short-lived tile tokens.
- **Rasters.** Imagery and elevation become Cloud Optimized GeoTIFFs, with colour relief and hillshade.
- **Remote layers.** Add XYZ, WMS, vector tile and PMTiles sources, directly or through a guarded proxy.
- **Feature editing.** Change attributes and draw features on uploaded data, with an edit history.
- **Exports.** GeoPackage, GeoJSON, CSV, Shapefile, FlatGeobuf and KML.
- **Public catalogue.** An optional page where visitors search your public maps and layers.
- **Single sign-on.** Sign in with one OpenID Connect provider.

## 6. Run it yourself

Short text: Karta runs as two containers, `karta-app` and `karta-worker`, next to PostgreSQL with PostGIS, an S3-compatible object store and Hatchet. One Docker Compose file starts all of it.

A code block with the first commands of the quick start, copied from the tested "Quick start" page once that page exists. Do not write commands here from memory.

Button: "Read the quick start".

## 7. Where the project stands

Plain and honest:

- Karta is at version 0.2.0. The features planned for version 1 are built.
- The API can still change before 1.0.0.
- Not included: serving WMS and WMTS, server-rendered map images, tile grids other than Web Mercator.

Links: roadmap, known limitations, changelog.

## 8. Open source

Text: The server is licensed under AGPL-3.0. Client SDKs and JSON Schemas are MIT. The core will stay under an OSI-approved licence.

Links: GitHub, contributing guide.

## 9. Footer

Documentation, GitHub, licence, security. Copyright (c) 2026 Jatmiko Herjati and kartaCMS contributors.
