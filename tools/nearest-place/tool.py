"""For each area: the nearest place, how far it is, and whether that is too far.

An example to start your own tool from. Copy it, with karta_tool.py beside it.
"""

import numpy as np
from osgeo import gdal, ogr

import karta_tool

gdal.UseExceptions()

MANIFEST = {
    "contract": 1,
    "name": "nearest-place",
    # Change it whenever the same data can give another result.
    "version": "1.0.0",
    "title": "Nearest place",
    "description": "Finds the place nearest to the centre of each area, such as the nearest "
    "hospital to each district, in a straight line.",
    "inputs": [
        {"name": "areas", "title": "Areas", "kind": "vector", "geometry": "polygon"},
        {"name": "places", "title": "Places", "kind": "vector", "geometry": "point"},
    ],
    "params": {
        "type": "object",
        "additionalProperties": False,
        "required": ["name_field"],
        "properties": {
            "name_field": {
                "type": "string",
                "title": "Name of a place",
                "description": "The field of the places that has their name.",
                # Karta shows a list with the text fields of this input.
                "x-karta-field": {"input": "places", "types": ["text"]},
            },
            "limit_km": {
                "type": "number",
                "title": "Too far from",
                "description": "In kilometres.",
                "minimum": 0,
                "default": 30,
            },
        },
    },
    "output": {
        "geometry": "polygon",
        "keepsFieldsOf": "areas",
        "fields": [
            {"name": "nearest_name", "type": "text", "title": "Nearest place"},
            {"name": "nearest_km", "type": "number", "title": "Distance to it (km)"},
            {"name": "too_far", "type": "boolean", "title": "Too far"},
        ],
    },
}


def on_a_ball(points):
    """Longitudes and latitudes as points on a ball with the radius 1."""
    lon, lat = np.radians(np.array(points, dtype=float)).T
    return np.column_stack([np.cos(lat) * np.cos(lon), np.cos(lat) * np.sin(lon), np.sin(lat)])


def read_places(file, name_field):
    source = gdal.OpenEx(str(file))
    points, names = [], []
    for feature in source.GetLayer(0):
        shape = feature.GetGeometryRef()
        if shape is None or shape.IsEmpty():
            continue
        # A feature can hold several points. Each counts.
        for part in [shape] if shape.GetGeometryCount() == 0 else shape:
            points.append((part.GetX(), part.GetY()))
            names.append(feature[name_field])
    if not points:
        raise karta_tool.ToolError("The layer of places has no points.")
    return points, names


def run(job):
    limit = job.params["limit_km"]
    points, names = read_places(job.inputs["places"], job.params["name_field"])
    balls = on_a_ball(points)

    source = gdal.OpenEx(str(job.inputs["areas"]))
    areas = source.GetLayer(0)
    # A copy of the areas with all their fields. The file's own two columns keep the names that
    # they have, so that a field called fid or geom isn't lost.
    names_of_columns = [
        f"FID={areas.GetFIDColumn() or 'karta_fid'}",
        f"GEOMETRY_NAME={areas.GetGeometryColumn() or 'karta_geom'}",
    ]
    result = gdal.VectorTranslate(
        str(job.result), source, format="GPKG", layerCreationOptions=names_of_columns
    )
    layer = result.GetLayer(0)
    layer.CreateField(ogr.FieldDefn("nearest_name", ogr.OFTString))
    layer.CreateField(ogr.FieldDefn("nearest_km", ogr.OFTReal))
    yes_or_no = ogr.FieldDefn("too_far", ogr.OFTInteger)
    yes_or_no.SetSubType(ogr.OFSTBoolean)
    layer.CreateField(yes_or_no)

    total, empty = layer.GetFeatureCount(), 0
    layer.StartTransaction()
    for number, feature in enumerate(layer, 1):
        shape = feature.GetGeometryRef()
        if shape is None or shape.IsEmpty():
            empty += 1
            continue
        centre = shape.Centroid()
        # The largest product is the nearest on a ball. The earth isn't quite one: of two
        # places that are almost equally far, it can choose the one that is 0.5 % farther.
        nearest = int(np.argmax(balls @ on_a_ball([centre.GetPoint_2D()])[0]))
        line = ogr.Geometry(ogr.wkbLineString)
        line.AssignSpatialReference(shape.GetSpatialReference())
        line.AddPoint_2D(*centre.GetPoint_2D())
        line.AddPoint_2D(*points[nearest])
        km = line.GeodesicLength() / 1000
        feature["nearest_name"] = names[nearest]
        feature["nearest_km"] = km
        feature["too_far"] = int(km > limit)
        layer.SetFeature(feature)
        if number % 1000 == 0:
            job.progress(number / total, f"{number} of {total}")
    layer.CommitTransaction()
    result.Close()

    job.used.update({"limit_km": limit, "places": len(points)})
    job.note("Distances are straight lines from the centre of an area, not by road.")
    if empty:
        job.note(f"Areas without a shape, left empty: {empty}.")


if __name__ == "__main__":
    karta_tool.serve(MANIFEST, run)
