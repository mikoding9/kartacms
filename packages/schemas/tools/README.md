# Custom tools: manifest and protocol (experimental)

A custom tool is a small HTTP service that the operator runs beside `karta-worker`. **It is experimental: this contract can change in any release, without a way to move over.** The worker is the only client. A tool gets no database, storage or Hatchet access and needs none: the worker offers it the files and takes the result.

The worker speaks **OGC API - Processes 1.0** (18-062r2) to a tool, which offers one process. `tools/karta_tool.py` does all of it for a tool written in Python, from a manifest. For a tool in another language, software for the standard helps, but it isn't enough: the process needs the additions below, must fetch its files by link, and must give back a GeoPackage.

## The manifest

What Karta knows about a tool. In Python you write it. In other languages you write the process description that says the same, and the worker reads the manifest out of it.

`tool_manifest.schema.json` defines it. These rules can't be written in a JSON Schema, so each side checks them in code:

1. As JSON it is at most 64 KB (65,536 bytes).
2. The names of the inputs are all different, and so are those of the output's fields.
3. The first input is `vector` and required.
4. Only a vector input has `geometry`. Only an optional input (`"required": false`) has `whenAbsent`.
5. Every name in `params.required` is in `params.properties`.
6. `x-karta-field.input` and `output.keepsFieldsOf` name a vector input. A parameter with `x-karta-field` that is required needs an input that is required.
7. Every `default` and every value of an `enum` fits its own parameter.
8. No parameter has the name of an input: in the standard both are inputs.

`fixtures/manifests.json` has manifests with `valid` and, for the invalid ones, which rule they break.

## Parameters

`params` is a JSON Schema of a small subset: one flat object of text, numbers, yes or no, and lists of those. No `$ref`, no `pattern`, no `format`. As in JSON Schema, `5.0` is an integer, `true` is not a number, and lengths count Unicode characters. `NaN` and `Infinity` are refused. `uniqueItems` compares numbers by value. A text has at most 1,000 characters, also without `maxLength`.

A parameter left out has the schema's `default`, or the tool sees that it is absent. `null` is not a way to leave one out. `fixtures/params.json` has values with `valid`.

## The process description

`GET /processes/{name}` answers it, where `{name}` is the tool's name. `fixtures/process.json` is the description of the manifest in `fixtures/manifests.json`.

| Manifest | Process description |
|---|---|
| `name`, `version`, `title`, `description` | `id`, `version`, `title`, `description` |
| An input that is a vector layer | An input whose `schema` has `"contentMediaType": "application/geopackage+sqlite3"` |
| An input that is a raster | The same with `"image/tiff; application=geotiff"` |
| A parameter | An input with the parameter's `schema`. The standard writes an exclusive limit as `"minimum": 0, "exclusiveMinimum": true` |
| `required` | `minOccurs`: 1 or 0. `maxOccurs` is 1 |
| `output` | The output `result`, a GeoPackage |
| | The output `report`, JSON: `used` and `notes`, below |

`jobControlOptions` must have `async-execute` and `dismiss`, and `outputTransmission` must have `value` and `reference`.

What the standard has no word for stands in `additionalParameters`, which it has for this. Each value is a list:

| Where | Name | Value |
|---|---|---|
| The process | `karta-contract` | `["1"]` |
| The process | `karta-source` | The input that is the recipe's result so far: `["regions"]` |
| The process | `karta-image` | The image it runs from, if known |
| A file input | `karta-geometry` | `["polygon"]`, `["line"]` or `["point"]` |
| An optional file input | `karta-when-absent` | One sentence |
| A parameter | `karta-field` | `[{"input": "regions", "types": ["text"]}]`: the manifest's `x-karta-field` |
| `result` | `karta-geometry` | As above. Needed |
| `result` | `karta-fields` | The fields that the tool adds: a list of `{"name", "type", "title", "description"}` |
| `result` | `karta-keeps-fields-of` | The input whose fields the result has too |

Send the members of `inputs` in the order in which people should see them.

## The protocol

| Request | Answer |
|---|---|
| `GET /processes/{name}` | 200 and the process description |
| `POST /processes/{name}/execution`, below | 201 and the job's status; 400 wrong inputs; 503 busy, with `Retry-After` |
| `GET /jobs/{id}` | 200 and the job's status |
| `GET /jobs/{id}/results` | 200 and the results; 404 while it isn't done |
| `GET` the link of `result` | 200 and the GeoPackage |
| `DELETE /jobs/{id}` | 200 and the status `dismissed`: stopped, and its files deleted |

The worker asks for nothing else. The standard wants more of a server (`/`, `/api`, `/conformance`, `/processes`), and `karta_tool.py` has it.

```json
{
  "inputs": {
    "regions": {"href": "http://172.20.0.3:41234/q8Zt…", "type": "application/geopackage+sqlite3"},
    "landcover": {"href": "http://172.20.0.3:41234/Vb3x…", "type": "image/tiff; application=geotiff"},
    "technology": "solar"
  },
  "outputs": {
    "result": {"transmissionMode": "reference"},
    "report": {"transmissionMode": "value"}
  },
  "response": "document"
}
```

- **Files come by link.** The worker opens a port for each run, at the address it calls the tool from. A link works until the job ends, and gives its file three times at most. So the tool must be able to reach the worker.
- **Fetch only from the one who asks.** The address in a link must be the one that the request came from. A tool that fetches any link is a way into other networks. Follow no redirect.
- **Compare the bytes with `Content-Length`.** A connection that breaks off can look like the end of the file.
- **A vector input** is a GeoPackage with one layer, in WGS 84. A raster input is a GeoTIFF with one band, with its coordinate system and nodata value in it.
- **An optional input** that isn't in the request isn't given.
- **Fields named `fid` or `geom`.** A GeoPackage calls its own two columns that, unless you say otherwise. A field of the same name, in any letters, then fails or gets the numbers of the rows. So make the layer with other names. With GDAL in Python: `CreateLayer(name, srs, kind, ["FID=karta_fid", "GEOMETRY_NAME=karta_geom"])`, which is also how Karta names them in the files it offers. With `ogr2ogr`: `-lco FID=karta_fid -lco GEOMETRY_NAME=karta_geom`.
- **A job holds its place,** and its files, until it is deleted. The client deletes every job, also one that is done or failed. A job that nobody asked about for 10 minutes is deleted by the tool.
- **An error** is JSON as the standard has it, `{"type": "…", "title": "…", "status": 400, "detail": "a sentence for people"}`. The worker shows `detail`.
- **The link of `result`** must lead to the tool itself: the address by which the worker knows it, or a path alone. The worker follows no redirect.

`karta_tool.py` also takes what the standard has and the worker doesn't use: files inside the request as base64 (4 MB for the whole request), parameters by link, and results in each of the standard's forms. It never waits with its answer until a job is done, and it calls nobody back.

A field that a tool keeps goes through two files, and comes back in the type it had. On the way it can lose what a GeoPackage can't hold: the digits of a decimal number after the 15th, the part of a second below a millisecond, and `NaN`, which becomes empty. Dates before Christ and endless ones come back empty or wrong, and a date after the year 9999 stops the recipe.

### The status and the results of a job

```json
{"type": "process", "jobID": "…", "status": "running", "progress": 40, "message": "Counting cells"}
{"type": "process", "jobID": "…", "status": "failed", "progress": 40, "message": "The land cover does not overlap the regions."}
```

- `status` is `accepted` (it fetches its files), `running`, `successful`, `failed` or `dismissed`.
- `progress` is a whole number from 0 to 100. `message` is at most 500 characters of plain text; for `failed` it is the reason, for people.

```json
{
  "result": {"href": "http://tool-available-land:8080/jobs/…/results/result", "type": "application/geopackage+sqlite3"},
  "report": {"value": {"used": {"mw_per_km2": 3}, "notes": ["…"]}}
}
```

- `used` says which values the tool worked with: one flat object of texts, numbers, booleans, null, and lists of them, at most 8 KB as JSON. `notes` are at most five texts of at most 500 characters. A client drops what is over these limits, and shows both as plain text "reported by the tool".

`fixtures/protocol.json` has exchanges in order, for a test of either side: `request`, then the `status` and the `body` of the answer.

## Licence

MIT, as everything in this package.
