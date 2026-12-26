# Sample data

What "Try it with sample data" loads (D-218). The files come with the `karta-app` image; nothing is downloaded when someone loads them.

- `sample-data.gpkg`: a GeoPackage with two tables, `earthquakes` (1,311 points) and `cities` (243 points).
- `map.json`: the finished map. It names each layer by its table; the server puts in the ids. `src/sample/content.test.ts` checks it against the file and against the schema of a map's design.

## Sources and terms

Both were read on 2026-12-26.

### earthquakes

- **From**: the U.S. Geological Survey's earthquake catalogue, <https://earthquake.usgs.gov/fdsnws/event/1/>, magnitude 6 and more, from 2016 to 2025.
- **Terms**: public domain. "Most U.S. Geological Survey (USGS) information resides in the Public Domain and may be used without restriction", and the USGS asks for credit: <https://www.usgs.gov/information-policies-and-instructions/acknowledging-or-crediting-usgs>.
- **Changes**: the catalogue also has what other networks worked out. Only the rows whose network, location and magnitude are all the USGS's own (`net`, `locationSource` and `magSource` are `us`) are here, and no explosions: 1,311 of 1,333. The depth is also given as a class: shallow below 70 km, intermediate below 300 km, and deep, [as the USGS does](https://www.usgs.gov/programs/earthquake-hazards/determining-depth-earthquake).

### cities

- **From**: Natural Earth, populated places (simple), 1:110m, version 5.1.2, <https://www.naturalearthdata.com/downloads/110m-cultural-vectors/110m-populated-places/>.
- **Terms**: public domain. "No permission is needed to use Natural Earth. Crediting the authors is unnecessary": <https://www.naturalearthdata.com/about/terms-of-use/>.
- **Changes**: all rows, with the name, the country, the population of the urban area, and whether it is a capital.

## Building it again

`python3 -I scripts/build-sample-data.py`, from the repository's root. It downloads both sources and needs `ogr2ogr` (GDAL). The same input gives the same file, but the USGS corrects its catalogue now and then. If the number of rows changes, change it here too.
