# kartaCMS schemas

The one place the TypeScript and Python sides meet (D-011, D-049):

- JSON Schemas for job payloads, from which both languages' types are generated.
- The JSON Schema of the row-rule language (D-084), in `rules/`. Its TypeScript types are generated with the job types; the worker does not read rules, so there is no Python model for it.
- The translation of a row rule into a MapLibre expression, for a map's display filter (D-175): `@karta/job-types/map-filter`, used by the server and the admin SPA.
- The checks of a field's rules for editing (D-180): `@karta/job-types/form-rules`, used by the server and the admin SPA. The worker does not read them.
- Address templates for links and images (D-188): `@karta/job-types/address-template`, used by the server, the admin SPA and the map viewer. Which fields can be a link, an image or Markdown (D-189): `@karta/job-types/field-display`, used by the server and the admin SPA.
- How each task runs in the job queue: `jobs/tasks.json`, with its queue, key, budget, attempts, timeout and the longest wait, and the name of the operator's setting for a number that can be changed. Both languages get it as data: `@karta/job-types/tasks` and `karta_job_types.generated.tasks`.
- Shared data files, such as the starting style for each geometry type.

Everything in this package, including the generated types, is licensed under the MIT licence (see `LICENSE`), unlike the AGPL-3.0 server.

## Starting styles

`styles/` holds the starting style for each geometry type (D-027, D-049): `point.json`, `line.json`, `polygon.json`, and `geometry.json` for columns that allow any geometry type; `raster.json` for imagery (D-095); and `raster-data.json` and `raster-elevation.json` for data rasters, whose colour-relief stops are fractions of the band's range (D-104), with `resampling: "nearest"` so that MapLibre does not blend data into nodata at the edges. `karta-app` reads them when it registers a table; `karta-worker` reads them when it ingests an upload. Neither side generates them in code.

Each file is `{ "layers": [...] }`: MapLibre style layers **without** `source` and `source-layer`. Each `id` is local to the style. The style service adds the source, the source layer and an id prefix when it assembles a map's style.
