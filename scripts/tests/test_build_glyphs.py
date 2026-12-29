"""The fonts' download (D-064): what it tries again, and what it gives up on at once."""

import importlib.util
import urllib.error
from pathlib import Path

import pytest

SCRIPT = Path(__file__).resolve().parents[2] / "deploy/fonts/build_glyphs.py"
spec = importlib.util.spec_from_file_location("build_glyphs", SCRIPT)
build_glyphs = importlib.util.module_from_spec(spec)
spec.loader.exec_module(build_glyphs)


@pytest.mark.parametrize(("code", "tries"), [(403, 2), (429, 2), (503, 2), (404, 1)])
def test_tries_again_when_the_server_is_busy(monkeypatch, tmp_path, code, tries):
    calls = []

    def fetch_once(url, dest, expected):
        calls.append(url)
        if len(calls) == 1:
            raise urllib.error.HTTPError(url, code, "no", {}, None)

    monkeypatch.setattr(build_glyphs, "fetch_once", fetch_once)
    monkeypatch.setattr(build_glyphs.time, "sleep", lambda _: None)
    if tries == 1:
        with pytest.raises(SystemExit):
            build_glyphs.fetch("https://example.org/a.ttf", tmp_path / "a.ttf", "")
    else:
        build_glyphs.fetch("https://example.org/a.ttf", tmp_path / "a.ttf", "")
    assert len(calls) == tries
