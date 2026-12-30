"""A custom tool for the tests that reads a raster: how many of its cells have one value."""

import karta_tool
import numpy as np
from osgeo import gdal, ogr

gdal.UseExceptions()

MANIFEST = {
    "contract": 1,
    "name": "count-cells",
    "version": "1.0.0",
    "title": "Count cells",
    "description": "Counts the cells of a raster that have a value.",
    "inputs": [
        {"name": "areas", "title": "Areas", "kind": "vector", "geometry": "polygon"},
        {"name": "cover", "title": "Land cover", "kind": "raster"},
    ],
    "params": {
        "type": "object",
        "additionalProperties": False,
        "required": ["value"],
        "properties": {"value": {"type": "integer", "title": "Value"}},
    },
    "output": {
        "geometry": "polygon",
        "keepsFieldsOf": "areas",
        "fields": [{"name": "cells", "type": "integer"}],
    },
}


def run(job: karta_tool.Job) -> None:
    cells = gdal.Open(str(job.inputs["cover"])).ReadAsArray()
    count = int(np.count_nonzero(cells == job.params["value"]))
    result = gdal.VectorTranslate(str(job.result), str(job.inputs["areas"]), format="GPKG")
    layer = result.GetLayer(0)
    layer.CreateField(ogr.FieldDefn("cells", ogr.OFTInteger))
    for feature in layer:
        feature["cells"] = count
        layer.SetFeature(feature)
    result.Close()
    job.used["value"] = job.params["value"]


if __name__ == "__main__":
    karta_tool.serve(MANIFEST, run)
