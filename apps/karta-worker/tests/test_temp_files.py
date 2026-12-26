"""What a killed worker left on its disk goes at the next start (D-223)."""

from __future__ import annotations

import os
import time
from pathlib import Path

from karta_worker import temp_files

DAY = 24 * 3600


def made(path: Path, age: float) -> Path:
    path.mkdir()
    file = path / "part.tif"
    file.write_bytes(b"x")
    for p in (file, path):
        os.utime(p, (time.time() - age,) * 2)
    return path


def test_only_old_directories_of_the_worker_go(tmp_path: Path) -> None:
    old = made(tmp_path / "karta-raster-old", 3 * DAY)
    running = made(tmp_path / "karta-raster-running", 3 * DAY)
    os.utime(running / "part.tif")  # another worker on this disk still writes to it
    new = made(tmp_path / "karta-build-new", 60)
    other = made(tmp_path / "somebody-elses", 3 * DAY)
    outside = made(tmp_path / "outside", 3 * DAY)
    link = tmp_path / "karta-link"
    link.symlink_to(outside)

    temp_files.drop_leftovers(tmp_path)

    assert not old.exists()
    assert all(p.exists() for p in (running, new, other, outside, outside / "part.tif"))


def test_a_disk_that_cannot_be_read_stops_nothing(tmp_path: Path) -> None:
    temp_files.drop_leftovers(tmp_path / "gone")
