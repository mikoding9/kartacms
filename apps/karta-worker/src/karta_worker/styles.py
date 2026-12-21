"""The starting styles (D-049): JSON files in ``packages/schemas/styles``.

The worker passes all four, by family, to ``karta.register_layer`` (D-058),
which picks the one for the layer's geometry type. ``karta-app`` reads the same
files; neither side generates them in code (rule 9).
"""

from __future__ import annotations

import json
import os
from functools import cache
from pathlib import Path
from typing import Any

__all__ = ["FAMILIES", "StyleError", "load_starting_styles", "styles_dir"]

FAMILIES = ("point", "line", "polygon", "geometry")


class StyleError(ValueError):
    """A starting style file is missing or invalid."""


def styles_dir() -> Path:
    """``KARTA_STYLES_DIR`` (set in the image), else ``packages/schemas/styles`` above this file."""
    configured = os.environ.get("KARTA_STYLES_DIR", "").strip()
    if configured:
        return Path(configured)
    for parent in Path(__file__).resolve().parents:
        candidate = parent / "packages" / "schemas" / "styles"
        if candidate.is_dir():
            return candidate
    raise StyleError("packages/schemas/styles not found; set KARTA_STYLES_DIR")


def _check(family: str, spec: Any) -> dict[str, Any]:
    layers = spec.get("layers") if isinstance(spec, dict) else None
    if not isinstance(layers, list) or not layers:
        raise StyleError(f"starting style {family!r} must have a non-empty 'layers' list")
    for layer in layers:
        if not isinstance(layer, dict) or not layer.get("id") or not layer.get("type"):
            raise StyleError(f"starting style {family!r}: every layer needs an id and a type")
        if "source" in layer or "source-layer" in layer:
            raise StyleError(f"starting style {family!r}: a layer style must not name its source")
    return spec


def load_starting_styles(directory: Path | None = None) -> dict[str, dict[str, Any]]:
    """All four starting styles by family: ``{"point": {...}, "line": ..., ...}``."""
    return {
        family: json.loads(json.dumps(spec))  # a copy the caller may change
        for family, spec in _load(str(directory or styles_dir())).items()
    }


@cache
def _load(directory: str) -> dict[str, dict[str, Any]]:
    styles: dict[str, dict[str, Any]] = {}
    for family in FAMILIES:
        path = Path(directory) / f"{family}.json"
        try:
            spec = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, ValueError) as e:
            raise StyleError(f"cannot read starting style {path}: {e}") from e
        styles[family] = _check(family, spec)
    return styles
