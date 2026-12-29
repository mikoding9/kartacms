# Custom tools: manifest and protocol (experimental)

A custom tool is a small HTTP service that the operator runs beside `karta-worker`. **It is experimental: this contract can change in any release, without a way to move over.** The worker is the only client. A tool gets no database, storage or Hatchet access and needs none: the worker sends it the files and takes the result.

`tools/karta_tool.py` speaks this protocol for a tool written in Python. These rules are for its client, and for tools in other languages.

## The manifest

`tool_manifest.schema.json` defines it. These rules can't be written in a JSON Schema, so each side checks them in code:

1. As JSON it is at most 64 KB (65,536 bytes).
2. The names of the inputs are all different, and so are those of the output's fields.
3. The first input is `vector` and required.
4. Only a vector input has `geometry`. Only an optional input (`"required": false`) has `whenAbsent`.
5. Every name in `params.required` is in `params.properties`.
6. `x-karta-field.input` and `output.keepsFieldsOf` name a vector input. A parameter with `x-karta-field` that is required needs an input that is required.
7. Every `default` and every value of an `enum` fits its own parameter.

`fixtures/manifests.json` has manifests with `valid` and, for the invalid ones, which rule they break.

## Parameters

`params` is a JSON Schema of a small subset: one flat object of text, numbers, yes or no, and lists of those. No `$ref`, no `pattern`, no `format`. As in JSON Schema, `5.0` is an integer, `true` is not a number, and lengths count Unicode characters. `NaN` and `Infinity` are refused. `uniqueItems` compares numbers by value. A text has at most 1,000 characters, also without `maxLength`.

A parameter left out has the schema's `default`, or the tool sees that it is absent. `null` is not a way to leave one out. `fixtures/params.json` has values with `valid`.

## The protocol

| Request | Answer |
|---|---|
| `GET /manifest` | 200 and the manifest |
| `POST /runs` with `{"params": {…}, "inputs": ["regions", "landcover"]}` | 201 `{"id": "…"}`; 400 wrong parameters or inputs; 503 busy, with `Retry-After` |
| `PUT /runs/{id}/inputs/{name}` with the file | 204; 400 not such a file, or cut off; 409 already started; 413 too large; 507 disk full |
| `POST /runs/{id}/start` | 202; 409 an input is still missing |
| `GET /runs/{id}` | 200 and the state, below |
| `GET /runs/{id}/result` | 200 and the GeoPackage; 409 not done |
| `DELETE /runs/{id}` | 204: stopped, and its files deleted |

- Every other answer than a file is JSON. An error is `{"error": "a sentence for people"}`. An unknown id, input or address is 404, a wrong method 405.
- `POST /runs` needs `Content-Type: application/json`, else 415, and is at most 256 KB. Every request with a body needs `Content-Length`: without it the answer is 411, and chunked bodies are refused.
- `inputs` names the files that will follow. Every required input must be in it. An optional one that isn't in it isn't given.
- A vector input is a GeoPackage with one layer, in WGS 84. A raster input is a GeoTIFF with one band, with its coordinate system and nodata value in it.
- **Fields named `fid` or `geom`.** A GeoPackage calls its own two columns that, unless you say otherwise. A field of the same name, in any letters, then fails or gets the numbers of the rows. So make the layer with other names. With GDAL in Python: `CreateLayer(name, srs, kind, ["FID=karta_fid", "GEOMETRY_NAME=karta_geom"])`, which is also how Karta names them in the files it sends. With `ogr2ogr`: `-lco FID=karta_fid -lco GEOMETRY_NAME=karta_geom`.
- An input can be sent again until the run starts; the last one counts. Starting a run that has started answers 202 again, so a client can repeat a request whose answer was lost.
- A run holds its place, and its files, until it is deleted. The client deletes every run, also one that is done or failed. A run that got no request for 10 minutes is deleted by the tool.
- The tool closes the connection after each answer. It never redirects; a client refuses redirects.
- When a file is refused while it is still being sent, the connection may break before the client has read why. The client then asks for the run's state, and compares sizes itself before it sends.

A field that a tool keeps goes through two files, and comes back in the type it had. On the way it can lose what a GeoPackage can't hold: the digits of a decimal number after the 15th, the part of a second below a millisecond, and `NaN`, which becomes empty. Dates before Christ and endless ones come back empty or wrong, and a date after the year 9999 stops the recipe.

### The state of a run

```json
{"state": "running", "progress": 0.4, "message": "Counting cells"}
{"state": "done", "progress": 1, "message": "", "used": {"mw_per_km2": 3}, "notes": ["…"]}
{"state": "failed", "progress": 0.4, "message": "The land cover does not overlap the regions."}
```

- `state` is `waiting` (created, not started), `running`, `done` or `failed`.
- `progress` is from 0 to 1. `message` is at most 500 characters of plain text; for `failed` it is the reason, for people.
- `used` says which values the tool worked with: one flat object of texts, numbers, booleans, null, and lists of them, at most 8 KB as JSON. `notes` are at most five texts of at most 500 characters. A client drops what is over these limits, and shows both as plain text "reported by the tool".

`fixtures/protocol.json` has exchanges in order, for a test of either side: `request`, then the `status` and the `body` of the answer. `"{id}"` stands for the id of the run, `"*"` for any value, and `file` for a body: `geopackage`, `geotiff` or `text`.

## Licence

MIT, as everything in this package.
