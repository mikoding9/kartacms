"""The command-line tools the worker image must provide (D-021)."""

import shutil
import subprocess

# Each tool and the arguments that print its version.
TOOLS: dict[str, list[str]] = {
    "ogr2ogr": ["--version"],
    "gdalinfo": ["--version"],
    "tippecanoe": ["--version"],
    "spreet": ["--version"],
    "build_pbf_glyphs": ["--version"],
}


def check() -> bool:
    """Print each tool's version; return False if any is missing or fails."""
    ok = True
    for name, args in TOOLS.items():
        path = shutil.which(name)
        if path is None:
            print(f"MISSING  {name}")
            ok = False
            continue
        result = subprocess.run([path, *args], capture_output=True, text=True, check=False)  # noqa: S603
        output = (result.stdout or result.stderr).strip().splitlines()
        first_line = output[0] if output else ""
        status = "ok" if result.returncode == 0 else f"exit {result.returncode}"
        ok = ok and result.returncode == 0
        print(f"{status:7}  {name}: {first_line}")
    return ok
