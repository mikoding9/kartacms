#!/usr/bin/env python3
"""Builds apps/karta-app/server/sample/sample-data.gpkg, the data of "Try it with sample data".

    python3 -I scripts/build-sample-data.py [--from DIR]

Downloads the two sources from their publishers, or reads earthquakes.csv and
cities.zip from DIR, and writes one GeoPackage with two tables. Needs ogr2ogr (GDAL).
What the sources are, and their terms: apps/karta-app/server/sample/README.md.
The USGS corrects its catalogue now and then, so a later build can differ a little.
"""

import argparse
import csv
import json
import os
import shutil
import subprocess
import tempfile
import urllib.request
from pathlib import Path

OUT = Path(__file__).resolve().parent.parent / "apps/karta-app/server/sample/sample-data.gpkg"
MAX_BYTES = 1_000_000

SOURCES = {
    "earthquakes.csv": "https://earthquake.usgs.gov/fdsnws/event/1/query?format=csv"
    "&starttime=2016-01-01&endtime=2026-01-01&minmagnitude=6",
    "cities.zip": "https://naciscdn.org/naturalearth/110m/cultural/"
    "ne_110m_populated_places_simple.zip",
}


def depth_class(km: float) -> str:
    """As the USGS does: usgs.gov/programs/earthquake-hazards/determining-depth-earthquake."""
    return "Shallow" if km < 70 else "Intermediate" if km < 300 else "Deep"


def point(lon: float, lat: float, properties: dict) -> dict:
    geometry = {"type": "Point", "coordinates": [lon, lat]}
    return {"type": "Feature", "properties": properties, "geometry": geometry}


def earthquakes(file: Path) -> list[dict]:
    with file.open(encoding="utf-8", newline="") as f:
        rows = list(csv.DictReader(f))
    # Only what the USGS worked out itself is certainly in the public domain: the
    # catalogue also takes locations and magnitudes from other networks.
    own = [
        r
        for r in rows
        if r["type"] == "earthquake" and r["net"] == r["locationSource"] == r["magSource"] == "us"
    ]
    print(f"earthquakes: {len(own)} of {len(rows)}")
    return [
        point(
            float(r["longitude"]),
            float(r["latitude"]),
            {
                "place": r["place"],
                "magnitude": float(r["mag"]),
                "depth": depth_class(float(r["depth"])),
                "depth_km": float(r["depth"]),
                "time": r["time"],
                "event_page": f"https://earthquake.usgs.gov/earthquakes/eventpage/{r['id']}",
            },
        )
        for r in sorted(own, key=lambda r: (r["time"], r["id"]))
    ]


def cities(file: Path, work: Path) -> list[dict]:
    out = work / "cities.geojson"
    ogr2ogr("-f", "GeoJSON", str(out), f"/vsizip/{file}")
    rows = json.loads(out.read_text(encoding="utf-8"))["features"]
    print(f"cities: {len(rows)}")
    return [
        point(
            *row["geometry"]["coordinates"],
            {
                "name": p["name"],
                "country": p["adm0name"],
                "population": p["pop_max"],
                "capital": p["adm0cap"] == 1,
            },
        )
        for row in rows
        for p in [row["properties"]]
    ]


def ogr2ogr(*args: str) -> None:
    program = shutil.which("ogr2ogr")
    if program is None:
        raise SystemExit("ogr2ogr is not installed. Install GDAL first.")
    # The same input gives the same file: no time of writing in it.
    env = {**os.environ, "OGR_CURRENT_DATE": "2026-01-01T00:00:00.000Z"}
    subprocess.run([program, *args], check=True, env=env)  # noqa: S603


def write(tables: dict[str, list[dict]], work: Path) -> None:
    made = work / "sample-data.gpkg"
    for name, features in tables.items():
        source = work / f"{name}.json"
        collection = {"type": "FeatureCollection", "features": features}
        source.write_text(json.dumps(collection, ensure_ascii=False), encoding="utf-8")
        add = ["-update"] if made.exists() else []
        ogr2ogr("-f", "GPKG", *add, "-nln", name, "-a_srs", "EPSG:4326", str(made), str(source))
    if made.stat().st_size > MAX_BYTES:
        raise SystemExit(f"The file has {made.stat().st_size} bytes, more than {MAX_BYTES}.")
    OUT.parent.mkdir(exist_ok=True)
    shutil.copyfile(made, OUT)
    print(f"{OUT}: {OUT.stat().st_size} bytes")


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--from", dest="folder", type=Path, help="a folder with both files")
    folder = parser.parse_args().folder
    with tempfile.TemporaryDirectory() as temporary:
        work = Path(temporary)
        if folder is None:
            folder = work
            for name, url in SOURCES.items():
                with urllib.request.urlopen(url, timeout=120) as answer:  # noqa: S310
                    (folder / name).write_bytes(answer.read())
        tables = {
            "earthquakes": earthquakes(folder / "earthquakes.csv"),
            "cities": cities((folder / "cities.zip").resolve(), work),
        }
        write(tables, work)


if __name__ == "__main__":
    main()
