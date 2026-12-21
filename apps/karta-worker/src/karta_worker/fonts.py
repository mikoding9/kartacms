"""Fonts and glyphs (D-064): the bundled font list and reading build_pbf_glyphs' output.

The bundled fonts (Noto Sans Regular, Bold, Italic) are listed in
``deploy/fonts/fonts.json``, the single source for the ``karta-app`` image, the
dev script and this module. The worker only needs their names, to refuse an
uploaded font whose name would clash with one of them.

build_pbf_glyphs (1.5.1) writes ``<out>/<file stem>/<start>-<end>.pbf``: the
directory is named after the font *file*, not the font. The font-stack name is
inside every PBF (``glyphs.stacks[0].name``, the font's family and style, e.g.
``Noto Sans Bold``), so that is where the name is read from.
"""

from __future__ import annotations

import json
import os
import re
from functools import cache
from pathlib import Path

__all__ = [
    "GLYPH_RANGES",
    "FontError",
    "bundled_font_names",
    "check_font_name",
    "fonts_file",
    "load_bundled_fonts",
    "pbf_stack_name",
    "read_glyph_dir",
]

# The 256 standard ranges: 0-255, 256-511, ..., 65280-65535.
GLYPH_RANGES = tuple(f"{start}-{start + 255}" for start in range(0, 65536, 256))

MAX_NAME_LENGTH = 200
# A font-stack name goes into URLs (comma-separated) and into style JSON.
_BAD_NAME = re.compile(r"[,/\\\x00-\x1f\x7f]")


class FontError(ValueError):
    """A font or its glyph output is not usable; the message is for people."""


def fonts_file() -> Path:
    """``KARTA_FONTS_FILE`` (set in the image), else ``deploy/fonts/fonts.json`` above this file."""
    configured = os.environ.get("KARTA_FONTS_FILE", "").strip()
    if configured:
        return Path(configured)
    for parent in Path(__file__).resolve().parents:
        candidate = parent / "deploy" / "fonts" / "fonts.json"
        if candidate.is_file():
            return candidate
    raise FontError("deploy/fonts/fonts.json not found; set KARTA_FONTS_FILE")


def load_bundled_fonts(path: Path | None = None) -> list[dict[str, str]]:
    """The entries of ``fonts.json``: ``name``, ``file``, ``url``, ``sha256`` each."""
    path = path or fonts_file()
    data = json.loads(path.read_text(encoding="utf-8"))
    fonts = data.get("fonts") if isinstance(data, dict) else None
    if not isinstance(fonts, list) or not fonts:
        raise FontError(f"{path}: expected a non-empty 'fonts' list")
    for font in fonts:
        if not isinstance(font, dict) or not all(
            isinstance(font.get(k), str) and font[k] for k in ("name", "file", "url", "sha256")
        ):
            raise FontError(f"{path}: every font needs name, file, url and sha256")
    return fonts


@cache
def bundled_font_names() -> frozenset[str]:
    return frozenset(font["name"] for font in load_bundled_fonts())


def check_font_name(name: str) -> str:
    """The name, if it can be a font-stack name; otherwise :class:`FontError`."""
    if not name or name != name.strip():
        raise FontError("The font has no usable name.")
    if len(name) > MAX_NAME_LENGTH or _BAD_NAME.search(name):
        shown = name[:MAX_NAME_LENGTH]
        raise FontError(f'The font\'s name "{shown}" cannot be used as a font name.')
    return name


# --- Reading the PBF output -------------------------------------------------------------


def _varint(data: bytes, pos: int) -> tuple[int, int]:
    result = shift = 0
    while True:
        if pos >= len(data) or shift > 63:
            raise FontError("A glyph file is malformed.")
        byte = data[pos]
        pos += 1
        result |= (byte & 0x7F) << shift
        if not byte & 0x80:
            return result, pos
        shift += 7


def _fields(data: bytes):
    """(field number, wire type, value) of one protobuf message; LEN values as bytes."""
    pos = 0
    while pos < len(data):
        key, pos = _varint(data, pos)
        number, wire = key >> 3, key & 7
        if wire == 0:
            value, pos = _varint(data, pos)
        elif wire == 2:
            length, pos = _varint(data, pos)
            if pos + length > len(data):
                raise FontError("A glyph file is malformed.")
            value, pos = data[pos : pos + length], pos + length
        elif wire == 1:
            value, pos = data[pos : pos + 8], pos + 8
        elif wire == 5:
            value, pos = data[pos : pos + 4], pos + 4
        else:
            raise FontError("A glyph file is malformed.")
        yield number, wire, value


def pbf_stack_name(data: bytes) -> tuple[str, str]:
    """The (font-stack name, range) of a glyph PBF: ``glyphs { stacks { name, range } }``."""
    for number, wire, stack in _fields(data):
        if number == 1 and wire == 2:
            name = rng = None
            for n, w, value in _fields(stack):
                if n == 1 and w == 2:
                    name = value.decode("utf-8", "replace")
                elif n == 2 and w == 2:
                    rng = value.decode("utf-8", "replace")
                if name is not None and rng is not None:
                    return name, rng
            break
    raise FontError("A glyph file has no font name.")


def read_glyph_dir(directory: Path) -> tuple[str, dict[str, Path]]:
    """Check one build_pbf_glyphs output directory: all 256 ranges, one font name.

    Returns the name and ``{range: path}``.
    """
    files = {p.name.removesuffix(".pbf"): p for p in directory.glob("*.pbf") if p.is_file()}
    missing = [r for r in GLYPH_RANGES if r not in files]
    if missing:
        raise FontError(
            f"The glyph build is incomplete: {len(missing)} of {len(GLYPH_RANGES)} ranges missing."
        )
    names = set()
    for rng in GLYPH_RANGES:
        name, inner_range = pbf_stack_name(files[rng].read_bytes())
        if inner_range != rng:
            raise FontError("A glyph file holds the wrong range.")
        names.add(name)
    if len(names) != 1:
        raise FontError("The glyph files name more than one font.")
    return names.pop(), {r: files[r] for r in GLYPH_RANGES}
