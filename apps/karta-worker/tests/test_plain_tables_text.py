"""The check that a table is a plain one is the same on both sides (D-223)."""

import re
from pathlib import Path

import pytest

from karta_worker.plain_tables import NOT_PLAIN

APP = Path(__file__).parents[2] / "karta-app/server/src/data/plain-tables.ts"


# The worker's own container has only the worker's files.
@pytest.mark.skipif(not APP.parents[3].is_dir(), reason="karta-app is not beside it")
def test_karta_app_asks_the_same() -> None:
    match = re.search(r"const NOT_PLAIN = sql\.raw\(`(.*?)`\);", APP.read_text(), re.DOTALL)
    assert match is not None
    assert match.group(1).split() == NOT_PLAIN.split()
