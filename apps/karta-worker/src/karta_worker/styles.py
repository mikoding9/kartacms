"""The starting styles (D-049): JSON files in ``packages/schemas/styles``.

The worker passes all four, by family, to ``karta.register_layer`` (D-058),
which picks the one for the layer's geometry type. ``karta-app`` reads the same
files; neither side generates them in code (rule 9).

Rasters (D-104) have three more: ``raster.json`` for imagery and multiband,
``raster-data.json`` and ``raster-elevation.json`` for data. The data styles'
colour-relief stops are fractions 0..1 of the band's range; the worker maps
them to values when it makes a layer's style (:func:`raster_style`).
"""

from __future__ import annotations

import json
import os
from functools import cache
from pathlib import Path
from typing import Any

__all__ = [
    "FAMILIES",
    "RASTER_STYLES",
    "StyleError",
    "load_raster_styles",
    "load_starting_styles",
    "raster_style",
    "raster_style_name",
    "styles_dir",
]

FAMILIES = ("point", "line", "polygon", "geometry")
RASTER_STYLES = ("raster", "raster-data", "raster-elevation")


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
        for family, spec in _load(str(directory or styles_dir()), FAMILIES).items()
    }


def load_raster_styles(directory: Path | None = None) -> dict[str, dict[str, Any]]:
    """The raster starting styles by name: ``{"raster": {...}, "raster-data": ..., ...}``."""
    return {
        name: json.loads(json.dumps(spec))
        for name, spec in _load(str(directory or styles_dir()), RASTER_STYLES).items()
    }


def raster_style_name(kind: str, elevation: bool = False) -> str:
    """The starting style for a raster kind (contract)."""
    if kind == "data":
        return "raster-elevation" if elevation else "raster-data"
    return "raster"


def _map_stops(expression: Any, minimum: float, maximum: float, offset: float) -> Any:
    """``["interpolate", interp, ["elevation"], f0, c0, f1, c1, ...]`` with values for fractions.

    Two transparent stops come first: ``offset`` (the value of code 0, nodata)
    and ``offset + gap / 2``, where ``gap = min - offset``, so nodata stays
    transparent through float32 rounding on the GPU (contract).
    """
    if not (isinstance(expression, list) and expression[:1] == ["interpolate"]):
        return expression
    head, stops = expression[:3], expression[3:]
    span = maximum - minimum
    gap = minimum - offset
    mapped: list[Any] = [offset, "rgba(0,0,0,0)", offset + gap / 2, "rgba(0,0,0,0)"]
    for i in range(0, len(stops) - 1, 2):
        fraction, colour = float(stops[i]), stops[i + 1]
        # A flat band (min = max) still needs ascending stops: spread them by 1.
        value = minimum + fraction * (span if span > 0 else 1.0)
        if value <= mapped[-2]:
            continue
        mapped += [value, colour]
    return [*head, *mapped]


def raster_style(
    styles: dict[str, dict[str, Any]],
    kind: str,
    *,
    elevation: bool = False,
    statistics: dict[str, float] | None = None,
    offset: float | None = None,
) -> dict[str, Any]:
    """A raster layer's default style: the starting style, with values for a data raster."""
    spec = json.loads(json.dumps(styles[raster_style_name(kind, elevation)]))
    if kind != "data" or statistics is None or offset is None:
        return spec
    for layer in spec["layers"]:
        paint = layer.get("paint") or {}
        if "color-relief-color" in paint:
            paint["color-relief-color"] = _map_stops(
                paint["color-relief-color"], statistics["min"], statistics["max"], offset
            )
    return spec


@cache
def _load(directory: str, names: tuple[str, ...] = FAMILIES) -> dict[str, dict[str, Any]]:
    styles: dict[str, dict[str, Any]] = {}
    for family in names:
        path = Path(directory) / f"{family}.json"
        try:
            spec = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, ValueError) as e:
            raise StyleError(f"cannot read starting style {path}: {e}") from e
        styles[family] = _check(family, spec)
    return styles
