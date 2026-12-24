"""The command-line tools and GDAL drivers the worker image must provide (D-021)."""

import shutil
import subprocess
import sys

from karta_worker import fonts

# Each tool and the arguments that print its version.
TOOLS: dict[str, list[str]] = {
    "ogr2ogr": ["--version"],
    "ogrinfo": ["--version"],
    "gdalinfo": ["--version"],
    "gdal_translate": ["--version"],
    "gdaladdo": ["--version"],
    "tippecanoe": ["--version"],
    "spreet": ["--version"],
    "build_pbf_glyphs": ["--version"],
}

# Vector drivers ingest needs (D-059): the four input formats and the output;
# exports (D-097) also write CSV and KML.
VECTOR_DRIVERS = ("GPKG", "GeoJSON", "FlatGeobuf", "ESRI Shapefile", "PostgreSQL", "CSV", "KML")
# Raster drivers raster_build needs (D-102, D-106): the inputs and the outputs.
RASTER_DRIVERS = ("GTiff", "COG", "JP2OpenJPEG", "HFA", "AAIGrid", "MBTiles", "PNG", "WEBP", "VRT")
# The image's Python runs the value encoding (karta_worker.dem_encode).
GDAL_PYTHON = "/usr/bin/python3"


def _run(args: list[str]) -> subprocess.CompletedProcess[str]:
    return subprocess.run(args, capture_output=True, text=True, check=False)  # noqa: S603


def check() -> bool:
    """Print each tool's version and the drivers; return False if anything is missing."""
    ok = True
    for name, args in TOOLS.items():
        path = shutil.which(name)
        if path is None:
            print(f"MISSING  {name}")
            ok = False
            continue
        result = _run([path, *args])
        output = (result.stdout or result.stderr).strip().splitlines()
        first_line = output[0] if output else ""
        status = "ok" if result.returncode == 0 else f"exit {result.returncode}"
        ok = ok and result.returncode == 0
        print(f"{status:7}  {name}: {first_line}")

    ogrinfo = shutil.which("ogrinfo")
    formats = _run([ogrinfo, "--formats"]).stdout if ogrinfo else ""
    # `ogrinfo --formats` prints e.g. `  ESRI Shapefile -vector- (rw+v): ...`.
    available = {line.strip().split(" -", 1)[0] for line in formats.splitlines()}
    for driver in VECTOR_DRIVERS:
        present = driver in available
        ok = ok and present
        print(f"{'ok' if present else 'MISSING':7}  GDAL driver {driver}")

    gdalinfo = shutil.which("gdalinfo")
    raster_formats = _run([gdalinfo, "--formats"]).stdout if gdalinfo else ""
    raster_available = {line.strip().split(" -", 1)[0] for line in raster_formats.splitlines()}
    for driver in RASTER_DRIVERS:
        present = driver in raster_available
        ok = ok and present
        print(f"{'ok' if present else 'MISSING':7}  GDAL raster driver {driver}")

    try:
        bindings = _run([GDAL_PYTHON, "-I", "-c", "import numpy, osgeo.gdal"]).returncode == 0
    except OSError:
        bindings = False
    ok = ok and bindings
    print(f"{'ok' if bindings else 'MISSING':7}  GDAL Python bindings and numpy ({GDAL_PYTHON})")

    # attachment_process runs Pillow in a process of its own (D-187), and so does this.
    pictures = "from PIL import features; assert features.check('webp') and features.check('jpg')"
    pillow = _run([sys.executable, "-I", "-c", pictures]).returncode == 0
    ok = ok and pillow
    print(f"{'ok' if pillow else 'MISSING':7}  Pillow with JPEG and WebP")

    # glyph_build refuses uploaded fonts named like a bundled one (D-064).
    try:
        names = sorted(fonts.bundled_font_names())
        print(f"ok       bundled fonts: {', '.join(names)}")
    except (OSError, ValueError) as e:
        ok = False
        print(f"MISSING  bundled font list: {e}")
    return ok
