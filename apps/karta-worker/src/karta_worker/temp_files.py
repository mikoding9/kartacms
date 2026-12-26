"""The worker's temporary files (D-223).

Every task makes a directory `karta-…` and removes it. A worker that is killed
can't, and its disk outlives the container: the next start removes what is left.
"""

from __future__ import annotations

import logging
import os
import shutil
import tempfile
import time
from pathlib import Path

log = logging.getLogger(__name__)

PREFIX = "karta-"
# Longer than any task writes nothing: workers on one machine share the disk.
LEFT_AFTER_SECONDS = 2 * 24 * 3600


def _last_change(directory: Path) -> float:
    newest = directory.stat().st_mtime
    for parent, _, names in os.walk(directory):
        for path in (Path(parent), *(Path(parent, name) for name in names)):
            newest = max(newest, path.lstat().st_mtime)
    return newest


def drop_leftovers(root: Path | None = None) -> None:
    """Remove the directories that nobody has written to for two days. Never raises."""
    root = root or Path(tempfile.gettempdir())
    try:
        found = [p for p in root.glob(f"{PREFIX}*") if p.is_dir() and not p.is_symlink()]
    except OSError as e:
        log.warning("Could not look for old temporary files: %s", e)
        return
    for path in found:
        try:
            if time.time() - _last_change(path) > LEFT_AFTER_SECONDS:
                shutil.rmtree(path)
                log.info("Removed old temporary files: %s", path.name)
        except OSError as e:  # another worker was faster, or they aren't ours
            log.warning("Could not remove %s: %s", path.name, e)
