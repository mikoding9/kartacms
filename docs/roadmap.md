# Roadmap

What version 1 needed is built, in 47 milestones up to 0.10.0. What each of them set out to do is in [this page as it was in 0.10.2](https://github.com/mikoding9/kartacms/blob/v0.10.2/docs/roadmap.md), what each release changed in the [changelog](../CHANGELOG.md), and why in the [decision log](decisions/decision-log.md).

## Before version 1

Fixes for what the first users and a review of the whole code find, and the limitations that [`status.md`](status.md) sorts under "Fix before 1.0".

## After version 1

- Adding and deleting rows in registered user tables, if people ask for it.
- SLD import and export.
- Uploaded fonts together with vector basemaps (a glyph endpoint that falls back to the basemap provider).
- A Helm chart.

## Version 2 and beyond

A direction, not a commitment: nothing here is designed or scheduled, and each part needs its own decisions first. Version 1 publishes spatial data. The later versions walk back up the path the data came from, and one idea runs through them all: **provenance**. Every map should be able to answer "where did this come from, and is it still current?"

### Version 2: derive

The first part is built: layers made from vector layers by a saved recipe, with filter, select by place, join, buffer, clip, erase and dissolve, made again when a source changes ([D-253](decisions/decision-log.md#d-253)). What follows is the whole direction, with that part in it.

New layers made from existing ones, by **recipes**. A recipe is a saved chain of tools with its parameters. The layer it makes remembers its recipe and sources, and is made again when a source changes, so the maps that use it stay current.

- **Built-in tools** on PostGIS (buffer, clip, dissolve, spatial join) and GDAL (slope, contours, zonal statistics).
- **Recipes** that publishers build from tools, save, run again and share.
- **Custom tools**, added by the operator or an admin: a container image and a manifest that describes its inputs and outputs in JSON Schema. The form, the validation and an OGC API Processes endpoint come from the manifest. Existing programs (PDAL, GRASS, WhiteboxTools, QGIS Processing) are wrapped, not rewritten.
- **Toolbox packs** for a field of work, such as hydrology, energy or forestry: recipes, tools, styles and documentation in one Git repository.

Start small: a few built-in tools, saved recipes and running again on change, tried on one real field of work, before custom tools. That first trial is **energy siting**: finding suitable places for solar, wind and grid projects from layers such as slope, land use, protected areas and distance to the grid.

To settle before any code:

- Custom tools get no database credentials. They receive files and return files, and the normal ingest loads the result, so the user's tables are never altered.

Settled with the first part: a layer that has a row rule for any team can't be used in a recipe, so a recipe leaks no rows that its reader may not see ([D-253](decisions/decision-log.md#d-253)).

### Version 3: collect

- **Connectors** that bring data in on a schedule or as it arrives: WFS, STAC, KoboToolbox and ODK, sensors (SensorThings, MQTT) and GNSS files.
- **Field collection**: forms, offline maps, photos, GPS tracks, and a review before the data goes live. It starts as an installable web app on top of feature editing and attachments, and works with QField for survey work. A native app only if the web app meets limits it cannot pass, such as GPS in the background or external GNSS receivers.

### Version 4: collaborate

The least certain part: ideas to explore.

- **Proposed changes**: branches, differences and reviews on a layer. A field team proposes edits, and a reviewer sees them on the map and accepts them.
- **Time**: a map as it was on a date, and what changed between two dates.
- **Federation**: instances that subscribe to each other's layers, so each organisation keeps its own data and they share one map.
- **Questions in plain language** that produce a recipe a person can read, correct and run again, not only an answer.
- **Drone photos to a map**: OpenDroneMap as a custom tool, producing an orthophoto and terrain.
- **Living reports**: text, maps and numbers that follow the data, each number traceable to its recipe and sources.
- **Classrooms**: a teacher shares a dataset and a recipe with a step missing, and students complete it.

## Far future, not planned

- Serving WMS and WMTS. Both need a server-side renderer, which would be an optional extra container. Until then, clients that need WMS can run GeoServer or QGIS Server on the same database.
