---
title: Write a custom tool
description: "Turn a Python script of your own into a step for making layers in Karta."
---

You have a calculation that Karta doesn't have, and you can write a little Python, or have an AI agent that does. This page turns it into a **custom tool**: a step that people can choose when they [make a layer from other layers](/docs/guides/make-a-layer-from-other-layers/).

It is for a Karta that you run yourself. The public demo doesn't take tools from visitors. If an agent does the work, begin at [Build it with an AI agent](#build-it-with-an-ai-agent).

:::note[Before version 1.0]
How Karta speaks with a tool can still change until version 1.0. The [changelog](/docs/project/changelog/) says how each time. A tool you write today may need a small change then.
:::

The example is small. After a cut, a field such as `area` still has the size of the whole feature. This tool measures each area again and adds a field with its size.

You need Docker, and a terminal in a new, empty folder.

## 1. Get the helper

`karta_tool.py` is one file that speaks with Karta for you. The two use a published standard, [OGC API - Processes](https://ogcapi.ogc.org/processes/), and you don't need to know it. It needs nothing but Python, and its licence (MIT) lets you copy it.

```sh
curl -LO https://raw.githubusercontent.com/mikoding9/kartacms/vKARTA_RELEASE/tools/karta_tool.py
```

## 2. Write the tool

A tool has two parts. The **manifest** says what it is called, which layers it needs, which settings it has, and which fields it adds. Karta makes the form in the panel from it. The function `run` does the work.

Save this as `tool.py`:

```python
"""Adds the size of each area, measured on the round earth."""

import karta_tool
from osgeo import gdal

gdal.UseExceptions()

SQUARE_METRES = {"km2": 1_000_000, "ha": 10_000}

MANIFEST = {
    "contract": 1,
    "name": "measure-area",
    "version": "1.0.0",
    "title": "Measure areas",
    "description": "Adds the size of each area.",
    "inputs": [
        {"name": "areas", "title": "Areas", "kind": "vector", "geometry": "polygon"},
    ],
    "params": {
        "type": "object",
        "additionalProperties": False,
        "properties": {
            "unit": {
                "type": "string",
                "title": "Unit",
                "description": "Square kilometres or hectares.",
                "enum": ["km2", "ha"],
                "default": "km2",
            },
        },
    },
    "output": {
        "geometry": "polygon",
        "keepsFieldsOf": "areas",
        "fields": [{"name": "measured_area", "type": "number"}],
    },
}


def run(job):
    unit = job.params["unit"]
    source = gdal.OpenEx(str(job.inputs["areas"]))
    areas = source.GetLayer(0)
    # A copy with all fields, which gets one more. The file has two columns of its own. They
    # keep their names, so that a field called fid or geom isn't lost.
    result = gdal.VectorTranslate(
        str(job.result),
        source,
        format="GPKG",
        layerCreationOptions=[
            f"FID={areas.GetFIDColumn()}",
            f"GEOMETRY_NAME={areas.GetGeometryColumn()}",
        ],
    )
    layer = result.GetLayer(0)
    layer.CreateField(gdal.ogr.FieldDefn("measured_area", gdal.ogr.OFTReal))
    total = layer.GetFeatureCount()
    if total == 0:
        raise karta_tool.ToolError("There are no areas to measure.")
    layer.StartTransaction()
    for number, feature in enumerate(layer, 1):
        size = feature.GetGeometryRef().GeodesicArea() / SQUARE_METRES[unit]
        feature.SetField("measured_area", size)
        layer.SetFeature(feature)
        if number % 1000 == 0:
            job.progress(number / total, f"{number} of {total}")
    layer.CommitTransaction()
    result.Close()
    job.used["unit"] = unit


if __name__ == "__main__":
    karta_tool.serve(MANIFEST, run)
```

What `run` works with:

- **`job.inputs`** has a file for each layer. Points, lines and areas come as a GeoPackage in longitude and latitude (WGS 84), a raster as a GeoTIFF with one band.
- **`job.params`** has the settings, already checked, with your defaults filled in.
- **`job.result`** is where you write the new layer: a GeoPackage with one layer, in WGS 84. `keepsFieldsOf` in the manifest promises that the fields of the input are still there, so copy them. If a layer already has a field that your tool adds, Karta refuses the step before your tool runs.
- **`job.used`** and **`job.note("…")`** tell people which values you worked with, and what to be careful about. Karta shows them with the layer.
- **`karta_tool.ToolError`** stops the run with a sentence for people. For any other error they see only its type, and the container's log has the rest.

The first input is always the layer as it is after the steps before yours, so it has points, lines or areas. A tool can have more inputs, also rasters. People choose a layer for each.

A raster keeps its own coordinate system, and its own value for missing data. Its cells may not all have the same size on the ground, so be careful when you count them as an area.

**To let people choose a field,** such as the one with the names, give a text setting this line. The form then lists the text fields of that input:

```python
"x-karta-field": {"input": "areas", "types": ["text"]},
```

## 3. Put it in an image

The example uses GDAL, a library that reads and writes map data. Its image has Python too. Save this as `Dockerfile`:

```dockerfile
FROM ghcr.io/osgeo/gdal:ubuntu-small-3.13.4
RUN useradd --system --uid 10010 --no-create-home tool
WORKDIR /app
COPY karta_tool.py tool.py ./
ENV KARTA_TOOL_HOST=0.0.0.0 PYTHONUNBUFFERED=1
USER tool
CMD ["python3", "tool.py"]
```

Then build it:

```sh
docker build -t measure-area .
```

## 4. Test it without Karta

First, let the helper check the manifest and how the tool answers:

```sh
docker run --rm --network none measure-area python3 tool.py check
```

It says `ok` twice, and that a whole run was not done. For that you need data. This gets four small areas, and makes a GeoPackage of them, the format in which Karta sends layers:

```sh
curl -LO https://raw.githubusercontent.com/mikoding9/kartacms/vKARTA_RELEASE/tools/nearest-place/sample/areas.geojson
docker run --rm --network none --user "$(id -u)" -v "$PWD:/data" -w /data measure-area \
  ogr2ogr areas.gpkg areas.geojson
```

Now run the tool on it:

```sh
docker run --rm --network none --user "$(id -u)" -v "$PWD:/data" -w /data measure-area \
  python3 /app/tool.py run --input areas=areas.gpkg --out result.gpkg
```

It prints the values that the tool used, and writes `result.gpkg`. Open it in QGIS and look at the field `measured_area`. **Check a few numbers by hand.** Karta can't tell whether they are right.

Then try it with your own data: [export](/docs/guides/export-data/) a layer from Karta as a GeoPackage, in WGS 84. The exported file has one field more than what Karta sends to a tool, `karta_fid`.

A tool with a raster needs a GeoTIFF with one band. `gdal_create`, in the same image, makes a small one with a single value, whose result you can work out by hand.

To choose the other unit, write `{"unit": "ha"}` in a file `p.json`, and add `--params p.json --overwrite` at the end.

The option `--network none` takes the internet away, as Karta does. A tool can't download anything while it runs. What it needs must be in the image.

## 5. Install it

Whoever runs the server installs the tool, as [Add a custom tool](/docs/operate/custom-tools/) says. In Karta's folder, make a Compose file for it from the template that comes with Karta:

```sh
sed -e 's/example/measure-area/g' -e 's/EXAMPLE/MEASURE_AREA/g' \
  deploy/compose.tool-example.yaml > deploy/compose.tool-measure-area.yaml
```

**The name must be the one in your manifest,** here `measure-area`. With another name, Karta shows the tool as **Can't be used**.

Then change `COMPOSE_FILE` in `.env`, and add the image. If `COMPOSE_FILE` has other files, keep them, and add the new one at the end:

```ini
COMPOSE_FILE=deploy/compose.yaml:deploy/compose.tool-measure-area.yaml
KARTA_TOOL_MEASURE_AREA_IMAGE=measure-area
```

Start it with `docker compose up -d`. **Measure areas** is then among the steps of a recipe, and under **Integrations**, **Tools**.

This works where you built the image. For a server elsewhere, push the image to a registry that the server can reach, and name it with its digest.

**After each change to the tool,** build the image again, and let Karta read it anew. Without the last line that can take five minutes:

```sh
docker compose up -d
docker compose restart karta-worker
```

## Build it with an AI agent

An agent such as Claude Code or Codex can do all of the above. Say what you want in your own words, and give it this beside it:

```text
Build a custom tool for my Karta. Read these first:
- The guide: https://kartacms.com/docs/guides/write-a-custom-tool/
- An example with two layers and settings, to copy:
  https://github.com/mikoding9/kartacms/tree/vKARTA_RELEASE/tools/nearest-place
- Every rule of the manifest:
  https://github.com/mikoding9/kartacms/blob/vKARTA_RELEASE/packages/schemas/tools/README.md
- How it is installed: https://kartacms.com/docs/operate/custom-tools/

Before you write code, ask me what is unclear: what exactly is measured, in which
unit, which field has the names, and what happens where data is missing.
If I don't answer, say what you assumed.

Work in a folder of its own. Use karta_tool.py as it is, and don't change it.
Step 1 of the guide says where to get it. The tool can't use the internet while it runs:
what it needs is in its image.

Show me that it is right, and say what you didn't check:
1. "tool.py check" with --input and --params says ok three times.
   It needs GeoPackages: step 4 of the guide makes one.
2. A few results agree with a calculation made in another way.
3. Try an empty layer, a shape with a hole, one with several parts, and a wrong setting.
   Each gives a right result, or a sentence that I understand.

Ask me before you change anything in Karta's folder, and show me the lines for its
.env file. Never print that file: it has passwords in it. Keep the files that
COMPOSE_FILE names already.
```

What stays with you:

- **Look at the numbers yourself.** An agent can be wrong and sound sure, and Karta can't tell whether a calculation is right. Take two or three places that you know.
- **Read what the tool does,** or let someone read it, before you give it layers that aren't public. It sees the whole of each layer.
- **Decide about the installation.** The agent needs access to the server for it. If you'd rather not give it, do step 5 yourself: it is one command and two lines.

Once the tool is installed, an agent can also make layers with it. It needs [an API key](/docs/guides/api-keys-and-tile-tokens/), and the part "Make a layer from other layers" of the [guide for agents](/docs/guides/make-maps-with-an-agent/) says how.

## Good to know

- **Change the version in the manifest** when the same data can give another result. Karta keeps the version with each layer, so that people can see what made it.
- **Changing the settings or fields can stop recipes** that use the tool. Someone then has to fill in that step again.
- **Another language than Python** works too. The [protocol](https://github.com/mikoding9/kartacms/blob/release/packages/schemas/tools/README.md) says what a tool must answer.
- **Write files only in `job.folder`.** It is deleted after the run. Nearly everything else in the container is read-only.
- **A run can be stopped at any time.** The helper ends your script, and every program it started.
- **Tell how far you are** with `job.progress(0.5, "Counting")` if the work takes long.

The [README of the tools](https://github.com/mikoding9/kartacms/blob/release/tools/README.md) has the second example, `nearest-place`. A larger tool, for energy planning, is in [karta-energy](https://github.com/mikoding9/karta-energy). The [description of the manifest and the protocol](https://github.com/mikoding9/kartacms/blob/release/packages/schemas/tools/README.md) has every rule, also for tools in other languages.
