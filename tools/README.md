# Custom tools (experimental)

A custom tool is your own calculation as a step of a kartaCMS recipe: Karta sends it layers and parameters, it gives back one new layer. It runs in a container of its own, without internet and without Karta's passwords. **This is experimental: how tools work can change in any release.**

- [`available-land/`](available-land/README.md): the first sample, for energy modelling.
- [`karta_tool.py`](karta_tool.py): one file that makes a Python script a tool. Copy it beside yours. It needs only Python's standard library, and Python 3.11 or newer.
- [The manifest and the protocol](../packages/schemas/tools/README.md), for tools in other languages. The protocol is OGC API - Processes 1.0 with a few additions.

Everything in this folder is under the [MIT licence](LICENSE), so you can start your own tool from it and choose its licence yourself.

## Making one

Start from `available-land/tool.py`. A tool is a manifest (its name, inputs, parameters and the fields it adds) and a function:

```python
import karta_tool


def run(job):
    regions = job.inputs["regions"]  # a file: GeoPackage, or GeoTIFF for a raster
    limit = job.params["limit"]  # checked, with your default filled in
    if limit > 100:
        raise karta_tool.ToolError("The limit is too high.")  # what the person reads
    job.progress(0.5, "Counting")
    ...  # write job.result, a GeoPackage in WGS 84
    job.used["limit"] = limit  # shown with the layer
    job.note("Two regions are empty.")  # at most five


if __name__ == "__main__":
    karta_tool.serve(MANIFEST, run)
```

Try it without Karta, then test it as Karta will use it:

```sh
python tool.py run --input regions=a.gpkg --params p.json --out result.gpkg
python tool.py check --input regions=a.gpkg --params p.json
```

Good to know:

- Files for the time of the run go to `job.folder`. The folder is deleted afterwards, and `/tmp` is the only place a tool can write in its container.
- **Fields named `fid` or `geom`.** A GeoPackage calls its own two columns that, unless you say otherwise. A field of the same name, in any letters, then fails or gets the numbers of the rows. So make the layer with other names. In Python: `CreateLayer(name, srs, kind, ["FID=karta_fid", "GEOMETRY_NAME=karta_geom"])`, which is also how Karta names them in the files it sends. With `ogr2ogr`: `-lco FID=karta_fid -lco GEOMETRY_NAME=karta_geom`. `python tool.py check` finds a `fid` that got lost.
- **What a kept field loses.** A field that a tool keeps goes through two files, and comes back in the type it had. On the way it can lose what a GeoPackage can't hold: the digits of a decimal number after the 15th, the part of a second below a millisecond, and `NaN`, which becomes empty. Dates before Christ and endless ones come back empty or wrong, and a date after the year 9999 stops the recipe.
- Each run is a process of its own. When someone cancels, it is killed with every program it started.
- Any other error than `ToolError` shows only its type to the person; the container's log has all of it.
- Say in `used` which values you worked with, above all those you chose yourself. Karta can't tell whether your numbers are right.

## Tests

```sh
uv run --with jsonschema pytest tools/tests
```
