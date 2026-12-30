# Available land for wind or solar (experimental)

How much land in each region could hold wind or solar parks, and how many megawatts at most? This tool answers that for any regions you have: counties, countries, or the areas around the nodes of a grid model. Energy models such as PyPSA take the number as `p_nom_max`, the upper limit of what they may build in a region.

It is the first sample of a [custom tool](../README.md) for kartaCMS. It works without Karta too.

## What it does

1. It lays a grid of 100 m cells over your regions, in a coordinate system that keeps areas true.
2. It looks up the land cover of each cell and keeps the classes where building is allowed.
3. It drops cells too close to a settlement: those whose centre is at most the given distance from the centre of a settlement cell.
4. It drops cells inside the excluded areas.
5. It counts what is left in each region and multiplies it by the megawatts per km².

A cell belongs to a region when its centre is inside. Regions may overlap: each is counted for itself.

## What it needs

| Input | What it is |
|---|---|
| `regions` | Polygons, with a field that names each |
| `landcover` | A raster with one band of whole numbers, each a class of land |
| `excluded_areas` | Polygons where nothing may be built, such as nature reserves. Optional; **without them the result is too high** |

| Parameter | If you leave it empty |
|---|---|
| `technology` | Required: `onshore_wind` or `solar` |
| `region_field` | Required: the field that names a region |
| `mw_per_km2` | 3 for wind, 4.6 for solar |
| `classes` | Wind: 20, 30, 40, 60, 100, 111–116, 121–126. Solar: 20, 30, 40, 50, 60, 90, 100 |
| `settlement_distance_m` | 1000 for wind, 0 for solar |
| `settlement_classes` | 50 |
| `unknown_classes` | 0, beside the raster's own nodata value |
| `cell_m` | 100 |
| `crs` | `EPSG:3035`, for Europe. Elsewhere write `auto`, or the code of your country's equal-area system |

These are the values of [PyPSA-Earth](https://github.com/pypsa-meets-earth/pypsa-earth/blob/main/config.default.yaml) (`renewable`, `onwind` and `solar`; read on 2026-12-29). The class numbers are those of the [Copernicus Global Land Cover](https://doi.org/10.5281/zenodo.3939050) map: 20 is shrubs, 40 cropland, 50 built-up. They are a convention of one model, not a rule of planning: use your own where you know better.

**With another map, fill in both `classes` and `settlement_classes`.** For CORINE, [PyPSA-Eur](https://github.com/PyPSA/pypsa-eur/blob/master/config/config.default.yaml) uses:

| | Wind | Solar |
|---|---|---|
| `classes` | 12–29, 31, 32 | 1–20, 26, 31, 32 |
| `settlement_distance_m` | 1000 | 0 |
| `settlement_classes` | 1–6 | |
| `mw_per_km2` | 3 | 5.1 |

## What you get

Your regions with all their fields, and:

| Field | Meaning |
|---|---|
| `area_km2` | Area of the region's shape |
| `available_km2` | Land that is left, counted in cells |
| `available_pct` | The same as a share of the region's cells |
| `unknown_pct` | Share of the cells without a known land cover |
| `p_nom_max_mw` | `available_km2` × `mw_per_km2` |
| `technology`, `mw_per_km2` | What it was calculated for |

A region smaller than a cell gets no result (empty, not 0), and a note says so. If your regions have a field with one of these names already, it is replaced, and a note says so.

## What it can't tell you

- **It is a technical ceiling, not a forecast.** Wind speed, sun, slope, the grid, roads, ownership, noise rules and public consent are not in it.
- **Never add wind and solar.** They can count the same land twice.
- **Cells of 100 m miss scattered houses.** The land cover map shows towns, not every farm, so in the countryside the distance rule finds too little.
- **Unknown land counts as unavailable.** Look at `unknown_pct`: where it is high, the result is too low. A town outside the raster isn't seen at all.
- **A missing layer of excluded areas raises the result**, and nothing in the numbers shows it. The notes do.
- **It differs from a PyPSA run.** PyPSA's own step (atlite) measures the distance to settlement as a diamond, not a circle, unless told otherwise, and doesn't see towns outside the region it works on. In four countries it gave 0.5 to 22 % more land for wind, the most where towns are close together (the Netherlands). For solar the difference was under 0.1 %. With the same settings, atlite and this tool counted the same cells. [The comparison](https://github.com/mikoding9/karta-energy/blob/main/available-land/README.md#compared-with-atlite) has the numbers.

It refuses a coordinate system in which areas are not true. That includes `ESRI:54009` (Mollweide), PyPSA-Earth's choice: as GDAL calculates it, areas are up to 0.7 % off.

## Running it

Build the image, from the root of the repository:

```sh
docker build -f tools/available-land/Dockerfile -t karta-tool-available-land tools
```

**With Karta**, in `.env`, then `docker compose up -d`:

```sh
COMPOSE_FILE=deploy/compose.yaml:deploy/compose.tool-available-land.yaml
KARTA_TOOL_AVAILABLE_LAND_IMAGE=karta-tool-available-land
```

It needs Docker 28 or newer, for a network without a way out.

**Without Karta**, on files in the current folder. `p.json` is, for example, `{"technology": "onshore_wind", "region_field": "name"}`:

```sh
docker run --rm --network none --user "$(id -u)" -v "$PWD:/data" -w /data karta-tool-available-land \
  python3 /app/tool.py run --input regions=regions.gpkg --input landcover=landcover.tif \
  --params p.json --out result.gpkg
```

Files must be a GeoPackage with one layer, and a GeoTIFF.

## Size

Measured on a laptop (ARM, one run at a time): a country of 9 million cells takes 2 seconds and 0.25 GB of memory. 800 million cells take a bit over a minute and 0.45 GB. The most is 1,000 million cells; the tool then says which cell size fits.

## Tests

They need GDAL, so they run in the image:

```sh
docker run --rm --user 0 -v "$PWD/tools:/tools:ro" karta-tool-available-land sh -c \
  "apt-get update -qq && apt-get install -qq python3-pytest >/dev/null && python3 -m pytest -p no:cacheprovider /tools/available-land/tests"
```
