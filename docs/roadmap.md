# Roadmap

What version 1 needed is built, in 47 milestones up to 0.10.0. What each of them set out to do is in [this page as it was in 0.10.2](https://github.com/mikoding9/kartacms/blob/v0.10.2/docs/roadmap.md), what each release changed in the [changelog](../CHANGELOG.md), and why in the [decision log](decisions/decision-log.md).

The part that was planned as version 2, **derive**, is built too, with 0.13.0: new layers made from existing ones by a recipe that is kept and run again when a source changes ([D-253](decisions/decision-log.md#d-253)), steps for rasters ([D-261](decisions/decision-log.md#d-261)), recipes as files to share ([D-262](decisions/decision-log.md#d-262)) and, still experimental, custom tools ([D-260](decisions/decision-log.md#d-260)). So the later versions below have moved up by one.

## Before version 1

Fixes for what the first users and a review of the whole code find, and the limitations that [`status.md`](status.md) sorts under "Fix before 1.0".

## After version 1

- Adding and deleting rows in registered user tables, if people ask for it.
- SLD import and export.
- Uploaded fonts together with vector basemaps (a glyph endpoint that falls back to the basemap provider).
- A Helm chart.
- More from recipes: a raster as the result, such as the slope as a layer of its own, and custom tools that give one back.
- **Toolbox packs** for a field of work, such as hydrology, energy or forestry: recipe files, tools, styles and documentation in one Git repository.

## Version 2 and beyond

A direction, not a commitment: nothing here is designed or scheduled, and each part needs its own decisions first. Version 1 publishes spatial data. The later versions walk back up the path the data came from, and one idea runs through them all: **provenance**. Every map should be able to answer "where did this come from, and is it still current?"

### Version 2: collect

- **Connectors** that bring data in on a schedule or as it arrives: WFS, STAC, KoboToolbox and ODK, sensors (SensorThings, MQTT) and GNSS files.
- **Field collection**: forms, offline maps, photos, GPS tracks, and a review before the data goes live. It starts as an installable web app on top of feature editing and attachments, and works with QField for survey work. A native app only if the web app meets limits it cannot pass, such as GPS in the background or external GNSS receivers.

### Version 3: collaborate

The least certain part: ideas to explore.

- **Proposed changes**: branches, differences and reviews on a layer. A field team proposes edits, and a reviewer sees them on the map and accepts them.
- **Time**: a map as it was on a date, and what changed between two dates.
- **Federation**: instances that subscribe to each other's layers, so each organisation keeps its own data and they share one map.
- **Questions in plain language** that produce a recipe a person can read, correct and run again, not only an answer.
- **OGC API Processes**: other software finds the custom tools of a Karta and runs them, described by the manifests they have now. The worker speaks this standard to the tools already ([D-266](decisions/decision-log.md#d-266)).
- **Drone photos to a map**: OpenDroneMap as a custom tool, producing an orthophoto and terrain.
- **Living reports**: text, maps and numbers that follow the data, each number traceable to its recipe and sources.
- **Classrooms**: a teacher shares a dataset and a recipe with a step missing, and students complete it.

## Far future, not planned

- Serving WMS and WMTS. Both need a server-side renderer, which would be an optional extra container. Until then, clients that need WMS can run GeoServer or QGIS Server on the same database.
