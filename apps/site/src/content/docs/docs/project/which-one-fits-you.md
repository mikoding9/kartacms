---
title: Which one fits you?
description: GeoServer, GeoNode, Martin and Karta compared, with what each one is for and when to choose it over Karta.
---

GeoServer, GeoNode, Martin and Karta all put spatial data on the web. They are open source, and they are made for different needs. This page helps you find yours, also when it is not Karta.

## The short answer

- **[GeoServer](https://geoserver.org/)** if other software asks for WMS, WFS or WMTS, or if your data is in many kinds of sources.
- **[GeoNode](https://geonode.org/)** if you want a data portal for many people, where metadata, documents and stories belong beside the maps.
- **[Martin](https://maplibre.org/martin/)** if you write the website yourself and only need tiles, fast.
- **Karta** if your data is in PostGIS or in files, and you want to go from there to a finished, shared map in the browser, on a small server.

## Side by side

| | GeoServer | GeoNode | Martin | Karta |
| --- | --- | --- | --- | --- |
| What it is | A map and data server | A data portal, built around GeoServer | A tile server | A content management system for maps |
| Who works in it | Administrators, in a web interface | Administrators, and people who upload and share data | Developers, with a configuration file | Administrators, and people who make maps |
| Data | Files, databases and other servers, with [many formats](https://docs.geoserver.org/main/en/user/data/) | Uploaded files and remote services | PostGIS, and tile files such as PMTiles and MBTiles | PostGIS tables, uploaded files and remote layers |
| Standards for other software | [WMS, WFS, WCS, WMTS and more](https://docs.geoserver.org/main/en/user/services/) | Those of its GeoServer, and CSW for metadata | TileJSON, and [OGC API – Tiles](https://maplibre.org/martin/ogc-api/) | OGC API – Tiles, OGC API – Features, TileJSON |
| Map images made on the server | Yes | Yes, by GeoServer | [In its larger "full" version](https://maplibre.org/martin/sources-styles/rendering/) | No |
| Tiles in grids other than Web Mercator | Yes | Yes, by GeoServer | [Yes](https://maplibre.org/martin/tile-grids/) | No |
| Styles | SLD, and CSS, YSLD or MapLibre styles [as extensions](https://docs.geoserver.org/main/en/user/styling/) | An editor in the browser | You bring MapLibre styles | An editor in the browser, MapLibre styles |
| A page for visitors | You build it | Maps, dashboards and stories | You build it | A page for each map, with charts and filters, and a public catalogue |
| Who may see what | Rules for each layer, and for rows with [GeoFence](https://docs.geoserver.org/main/en/user/extensions/geofence-server/gui/) | Permissions for each dataset, map or document, and limits to an area | [Left to a proxy](https://maplibre.org/martin/run-with-reverse-proxy/) in front of it | Teams for layers and maps, and row rules on live layers |
| Main language | Java | Python, with GeoServer in Java | Rust | TypeScript and Python |

We do not compare speed or memory here, because we have not measured the others. For Karta, the [memory table](/docs/operate/requirements/#memory) says what we measured and how.

## When to choose something else than Karta

Choose **GeoServer** when:

- desktop or government systems need WMS, WFS or WMTS;
- you need tiles or map images in a national grid;
- your data is in Oracle, SQL Server or another database that Karta does not read;
- your styles are in SLD.

Choose **GeoNode** when:

- you need metadata in formal standards such as ISO 19115, and a catalogue service that other catalogues can read;
- people should find documents, stories and dashboards in the same place as datasets;
- you want a long-standing community project rather than a young one kept by one person.

Choose **Martin** when:

- you already have developers who build the map, and tiles are the only missing part;
- you want one small program to run, with no job queue or object storage beside it;
- nobody needs to upload, style or share anything in a browser.

## When Karta fits

- Your tables are in PostGIS and should stay there. You register them, and nothing is copied while a layer is served live.
- The people who know the data should make the maps, without writing code.
- Visitors should get a finished page: your panels and texts, [numbers, charts and filters](/docs/guides/design-a-map/#add-numbers-charts-and-filters).
- The server is small.

Karta is also the youngest of the four, and not at version 1 yet. Read the [known limitations](/docs/operate/known-limitations/) before you decide.

## They work together

You need not choose only one:

- **GeoServer and Karta** can read the same PostGIS database. GeoServer answers WMS, and Karta makes the maps for the web. Karta can also show [a WMS layer](/docs/guides/add-a-remote-layer/) from GeoServer or GeoNode.
- **Martin and Karta** can both read your PostGIS tables, and Karta can show tiles from Martin as a remote layer.

## About this page

We checked it on 26 December 2026, in each project's own documentation: GeoServer 3.0.3, GeoNode 5.1.1, Martin 2.1.0 and Karta 0.8.0. We make Karta, so we know it best, and we can be wrong about the others. If something is wrong or out of date, please [tell us](https://github.com/mikoding9/kartacms/issues) and we will correct it.

Thank you to the people behind GeoServer, GeoNode and Martin. [Why I built Karta](/docs/project/why-karta/) says what Karta owes to them.
