"""The tool of packages/schemas/tools/fixtures, with some bad habits for the tests."""

import json
import os
import signal
import sqlite3
import subprocess
import sys
import threading
import time
from pathlib import Path

import karta_tool

FIXTURES = Path(__file__).resolve().parents[2] / "packages/schemas/tools/fixtures"
MANIFEST = json.loads((FIXTURES / "manifests.json").read_text(encoding="utf-8"))["manifest"]


def geopackage(path: Path, system: int = 4326, layers: int = 1, doubled: str = "REAL") -> None:
    """The least that is a GeoPackage with one layer, without GDAL."""
    path.unlink(missing_ok=True)
    db = sqlite3.connect(path)
    db.executescript(f"""
        PRAGMA application_id = 0x47504B47;
        CREATE TABLE gpkg_spatial_ref_sys (srs_id INTEGER, organization_coordsys_id INTEGER);
        CREATE TABLE gpkg_contents (table_name TEXT, data_type TEXT);
        CREATE TABLE gpkg_geometry_columns (table_name TEXT, geometry_type_name TEXT, srs_id INT);
        INSERT INTO gpkg_spatial_ref_sys VALUES ({system}, {system});
    """)  # noqa: S608
    for number in range(layers):
        db.executescript(f"""
            CREATE TABLE layer{number} (fid INTEGER PRIMARY KEY, geom BLOB, label TEXT(20),
                                        doubled {doubled});
            INSERT INTO gpkg_contents VALUES ('layer{number}', 'features');
            INSERT INTO gpkg_geometry_columns VALUES ('layer{number}', 'MULTIPOLYGON', {system});
        """)  # noqa: S608
    db.commit()
    db.close()


def run(job: karta_tool.Job) -> None:
    label = job.params["label"]
    job.progress(0.5, "Half way")
    # Where the tests look for what the job left.
    trace = os.environ.get("ECHO_TRACE")
    if trace:
        Path(trace, label).write_text(f"{os.getpid()} {Path.cwd()}")
    match label:
        case "fail":
            raise karta_tool.ToolError("The areas are empty.")
        case "hang":
            time.sleep(3600)
        case "family":
            child = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(3600)"])
            Path(trace, "child").write_text(str(child.pid))
            child.wait()
        case "orphan":
            child = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(3600)"])
            Path(trace, "child").write_text(str(child.pid))
        case "killed":
            os.kill(os.getpid(), signal.SIGKILL)
        case "exit":
            os._exit(3)
        case "bug":
            raise KeyError("a secret detail")
        case "memory":
            raise MemoryError
        case "thread":
            threading.Thread(target=time.sleep, args=(3600,)).start()
        case "chatty":
            print("x" * 1_000_000)
            for number in range(20_000):
                job.progress(number / 20_000, "\udc80" * 600)
        case "nothing":
            return
        case "folder":
            job.result.mkdir()
            (job.result / "a").write_text("a")
            return
        case "not a file":
            job.result.write_text("hello")
            return
        case "two layers":
            geopackage(job.result, layers=2)
            return
        case "wrong system":
            geopackage(job.result, system=3857)
            return
        case "wrong type":
            geopackage(job.result, doubled="TEXT")
            return
        case "nested":
            job.used["a"] = {"b": 1}
        case "large":
            geopackage(job.result)
            with open(job.result, "ab") as file:
                file.write(b"\0" * 300_000)
            return
    geopackage(job.result)
    job.used |= {"label": label, "count": job.params["count"]}
    job.note("One note.")


if __name__ == "__main__":
    karta_tool.serve(MANIFEST, run)
