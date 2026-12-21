"""The command-line tools and GDAL drivers the worker image must provide (D-021)."""

import shutil
import subprocess

from karta_worker import fonts

# Each tool and the arguments that print its version.
TOOLS: dict[str, list[str]] = {
    "ogr2ogr": ["--version"],
    "ogrinfo": ["--version"],
    "gdalinfo": ["--version"],
    "tippecanoe": ["--version"],
    "spreet": ["--version"],
    "build_pbf_glyphs": ["--version"],
}

# Vector drivers ingest needs (D-059): the four input formats and the output;
# exports (D-097) also write CSV and KML.
VECTOR_DRIVERS = ("GPKG", "GeoJSON", "FlatGeobuf", "ESRI Shapefile", "PostgreSQL", "CSV", "KML")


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

    # glyph_build refuses uploaded fonts named like a bundled one (D-064).
    try:
        names = sorted(fonts.bundled_font_names())
        print(f"ok       bundled fonts: {', '.join(names)}")
    except (OSError, ValueError) as e:
        ok = False
        print(f"MISSING  bundled font list: {e}")
    return ok
