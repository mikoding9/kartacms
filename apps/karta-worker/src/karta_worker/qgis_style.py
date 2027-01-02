"""A layer's style in QGIS (QML) as one of Karta's (D-282).

Pure: text in, a style and a list of notes out. The text comes from an uploaded file, so it
is read as data only. Entity declarations are refused, nothing it names is opened or run,
colours are written from parsed numbers, and there are limits on everything counted.

The style is what the panel's form writes: a model in ``metadata["karta:editor"]`` and the
MapLibre layers that follow from it, as ``modelToLayers`` in ``web/src/styles/model.ts``
makes them. The shared fixture ``packages/schemas/rules/fixtures/qgis_styles.json`` runs
through both.

A QGIS symbol is a stack of symbol layers, the first at the bottom. Each becomes a *look*,
what one drawing of the form can say: a circle, a line, or a fill with its outline.
Categories and classes whose looks differ in the main colour only are one drawing per look,
coloured by the field. Others are a drawing each, with a filter, while there are few.
"""

from __future__ import annotations

import json
import math
import re
from collections import Counter
from collections.abc import Callable, Iterable, Mapping, Sequence
from dataclasses import dataclass, field, replace
from decimal import Decimal
from itertools import pairwise
from typing import Any
from xml.parsers import expat

from karta_worker.rules import attribute_kind

__all__ = ["MAX_QML", "NOTES", "translate"]

NOTES = (
    "labels",
    "rules",
    "renderer",
    "expression",
    "data_defined",
    "symbol_layers",
    "symbol_type",
    "marker_shape",
    "units",
    "outline_opacity",
    "differences",
    "too_many",
    "hidden_values",
    "field_missing",
    "effects",
    "unreadable",
    "zooms",
)
"""What a style can say was not copied, in the order it is listed. ``zooms`` is no loss: the
layer is seen at some zooms only, as in QGIS, and may look empty at others."""

MAX_QML = 2_000_000
"""Characters of one style."""
MAX_NODES = 200_000
MAX_DEPTH = 60
MAX_ENTRIES = 2000
"""Categories or classes read; the form has far fewer."""
MAX_SYMBOL_LAYERS = 20

# The form's limits (model.ts, ColourEditors.tsx, classes.ts, lines.ts) and the server's
# (styles/validate.ts, styles/legend.ts, row-rule.ts).
MAX_DRAWINGS = 8
MAX_NAME = 60
MAX_CATEGORIES = 50
MAX_CLASSES = 10
MAX_DASHES = 8
MAX_DASH = 100
MAX_EDITOR_BYTES = 64 * 1024
MAX_LABEL = 100
MAX_LABEL_KEY = 300
MAX_RULE_VALUES = 200
MAX_RULE_TEXT = 1000
MAX_SAFE_INTEGER = 2**53 - 1
MAX_FILTER_INTEGER = 2**52 - 1

OTHER_COLOR = "#9ca3af"
NO_DATA_COLOR = "#d1d5db"

PIXELS = {"MM": 96 / 25.4, "Point": 96 / 72, "Inch": 96.0, "Pixel": 1.0}
HAIRLINE = 1.0
"""QGIS draws a width of 0 one pixel wide, whatever the screen."""
# Sizes on the ground have no fixed size on a screen. The largest of a style is drawn as
# this, and the others in proportion.
GROUND_MARKER = 16.0
GROUND_LINE = 3.0
SPARE_LINE = 1.5
"""A line of markers, arrows or hashes, drawn as a plain one."""
MAX_WIDTH = 100.0
MAX_RADIUS = 200.0
# What a pattern covers of its area, as Qt draws it: the opacity of the plain fill.
COVERAGE = {
    "dense1": 0.94,
    "dense2": 0.88,
    "dense3": 0.63,
    "dense4": 0.5,
    "dense5": 0.37,
    "dense6": 0.12,
    "dense7": 0.06,
}
PATTERN = 0.3

CAPS = {"flat": "butt", "round": "round", "square": "square"}
JOINS = {"miter": "miter", "round": "round", "bevel": "bevel"}
# In line widths, as Qt has them.
PENS = {
    "dash": [4, 2],
    "dot": [1, 2],
    "dash dot": [4, 2, 1, 2],
    "dash dot dot": [4, 2, 1, 2, 1, 2],
}
SYMBOLS = {"point": "marker", "line": "line", "polygon": "fill"}


class _NotCopied(Exception):
    """The layer gets Karta's own style, for this reason."""

    def __init__(self, note: str) -> None:
        super().__init__(note)
        self.note = note


# --- XML -------------------------------------------------------------------------------


@dataclass(slots=True)
class _Node:
    tag: str
    attrs: dict[str, str]
    children: list[_Node] = field(default_factory=list)
    text: str = ""

    def all(self, tag: str) -> list[_Node]:
        return [child for child in self.children if child.tag == tag]

    def first(self, tag: str) -> _Node | None:
        return next((child for child in self.children if child.tag == tag), None)


_WANTED = frozenset({"renderer-v2", "layerOpacity", "blendMode", "featureBlendMode"})


def _parse(qml: str) -> _Node:
    """The document's root with the few parts that are read, each with all it holds."""
    if len(qml) > MAX_QML:
        raise _NotCopied("unreadable")
    root: _Node | None = None
    stack: list[_Node] = []
    depth = 0
    nodes = 0

    def start(tag: str, attrs: dict[str, str]) -> None:
        nonlocal root, depth, nodes
        depth += 1
        if depth == 1:
            root = _Node(tag, attrs)
            stack.append(root)
            return
        # Below a part that is left out the stack is shorter than the document is deep.
        if len(stack) != depth - 1 or (depth == 2 and tag not in _WANTED):
            return
        nodes += 1
        if nodes > MAX_NODES or depth > MAX_DEPTH:
            raise _NotCopied("unreadable")
        node = _Node(tag, attrs)
        stack[-1].children.append(node)
        stack.append(node)

    def end(_tag: str) -> None:
        nonlocal depth
        if len(stack) == depth:
            stack.pop()
        depth -= 1

    def text(data: str) -> None:
        if depth == 2 and len(stack) == 2:
            stack[-1].text += data[:100]

    def refuse(*_args: Any) -> None:
        raise _NotCopied("unreadable")

    parser = expat.ParserCreate("UTF-8")
    parser.StartElementHandler = start
    parser.EndElementHandler = end
    parser.CharacterDataHandler = text
    parser.EntityDeclHandler = refuse
    parser.SetParamEntityParsing(expat.XML_PARAM_ENTITY_PARSING_NEVER)
    try:
        parser.Parse(qml.encode("utf-8"), True)
    except (expat.ExpatError, UnicodeError) as e:
        raise _NotCopied("unreadable") from e
    if root is None or root.tag != "qgis":
        raise _NotCopied("unreadable")
    return root


def _properties(node: _Node) -> dict[str, str]:
    """A symbol layer's settings: ``<prop k v>`` of QGIS 3.0 on, ``<Option name value>`` later."""
    found = {p.attrs.get("k", ""): p.attrs.get("v", "") for p in node.all("prop")}
    options = node.first("Option")
    if options is not None:
        found |= {o.attrs.get("name", ""): o.attrs.get("value", "") for o in options.all("Option")}
    return found


def _has_active_property(node: _Node) -> bool:
    """Whether a setting of the symbol or its layer comes from the data."""
    defined = node.first("data_defined_properties")
    waiting = [defined] if defined is not None else []
    while waiting:
        item = waiting.pop()
        if item.attrs.get("name") == "active" and item.attrs.get("value") in ("true", "1"):
            return True
        waiting += item.children
    return False


# --- Values ----------------------------------------------------------------------------


def _number(text: Any) -> float | None:
    try:
        value = float(text)
    except TypeError, ValueError:
        return None
    return value if math.isfinite(value) else None


def _tidy(value: float, digits: int = 2) -> int | float:
    """Rounded, and a whole number as one: 2 and not 2.0, as the form writes it."""
    value = round(value, digits)
    return int(value) if value == int(value) else value


def _exact(value: float) -> int | float:
    return int(value) if value == int(value) and abs(value) <= MAX_SAFE_INTEGER else value


def _js_text(value: str | int | float) -> str:
    """A value as ``String(value)`` gives it in the browser."""
    if not isinstance(value, float):
        return str(value)
    if value == 0:
        return "0"
    if 1e-6 <= abs(value) < 1e21:
        return format(Decimal(repr(value)), "f").removesuffix(".0")
    mantissa, _, power = repr(value).partition("e")
    return f"{mantissa.removesuffix('.0')}e{int(power):+d}"


@dataclass(frozen=True, slots=True)
class _Color:
    red: int
    green: int
    blue: int
    alpha: float = 1.0

    def hex(self, alpha: float = 1.0) -> str:
        """``#rrggbb``; what is seen through it is taken for white."""
        mixed = (
            round(255 + (channel - 255) * alpha) for channel in (self.red, self.green, self.blue)
        )
        return "#" + "".join(f"{channel:02x}" for channel in mixed)


_CHANNEL = re.compile(r"\s*(\d{1,3})\s*", re.ASCII)
_HEX = re.compile(r"#([0-9a-fA-F]{6})", re.ASCII)


def _color(text: str | None) -> _Color | None:
    """``r,g,b``, ``r,g,b,a`` and ``r,g,b,a,rgb:…`` of newer versions, or ``#rrggbb``."""
    if text is None or len(text) > 200:
        return None
    if match := _HEX.fullmatch(text.strip()):
        value = int(match[1], 16)
        return _Color(value >> 16, value >> 8 & 255, value & 255)
    matches = [_CHANNEL.fullmatch(part) for part in text.split(",")[:4]]
    channels = [int(match[1]) for match in matches if match]
    if len(channels) != len(matches) or len(channels) < 3 or max(channels) > 255:
        return None
    return _Color(*channels[:3], alpha=channels[3] / 255 if len(channels) > 3 else 1.0)


# --- Looks -----------------------------------------------------------------------------


@dataclass(frozen=True, slots=True)
class _Look:
    """What one drawing draws, for one category or class."""

    color: str
    """The main colour, which categories and classes vary."""
    opacity: float
    stroke: str | None = None
    """An outline's colour; None without an outline."""
    stroke_width: float = 0
    size: float = 0
    """A circle's radius or a line's width."""
    dash: tuple[float, ...] = ()
    cap: str | None = None
    join: str | None = None
    offset: float = 0

    def key(self) -> _Look:
        """The look without its main colour."""
        return replace(self, color="")


Looks = list[_Look]
"""A symbol's, from the bottom up."""


class _Symbols:
    """The renderer's symbols as looks for one geometry family."""

    def __init__(self, renderer: _Node, family: str, opacity: float, note: Callable) -> None:
        self.family = family
        self.opacity = opacity
        self.note = note
        group = renderer.first("symbols")
        self.nodes = {s.attrs.get("name", ""): s for s in (group.all("symbol") if group else [])}
        self.known: dict[str, Looks | None] = {}
        self.ground = {"size": 0.0, "width": 0.0}
        for symbol in self.nodes.values():
            for layer in self.layers(symbol):
                found = _properties(layer)
                for kind, name in (("size", "size"), ("width", "line_width")):
                    if found.get(f"{name}_unit", "MM") not in PIXELS:
                        value = _number(found.get(name)) or 0
                        self.ground[kind] = max(self.ground[kind], value)

    @staticmethod
    def layers(symbol: _Node) -> list[_Node]:
        """The symbol layers that are switched on, from the bottom up."""
        return [
            layer
            for layer in symbol.all("layer")[:MAX_SYMBOL_LAYERS]
            if layer.attrs.get("enabled", "1") != "0"
        ]

    def looks(self, name: str) -> Looks | None:
        """What the symbol draws: nothing for one that isn't seen, None for one that isn't there."""
        if name not in self.known:  # many categories may name one large symbol
            self.known[name] = self._read(name)
        found = self.known[name]
        return None if found is None else list(found)

    def _read(self, name: str) -> Looks | None:
        symbol = self.nodes.get(name)
        if symbol is None:
            return None
        if symbol.attrs.get("type") != SYMBOLS[self.family]:
            raise _NotCopied("symbol_type")
        alpha = _number(symbol.attrs.get("alpha", "1"))
        seen = self.opacity * min(1.0, max(0.0, 1.0 if alpha is None else alpha))
        if _has_active_property(symbol):
            self.note("data_defined")
        found: Looks = []
        spare: _Look | None = None
        for layer in self.layers(symbol):
            if _has_active_property(layer):
                self.note("data_defined")
            effect = layer.first("effect")
            if effect is not None and effect.attrs.get("enabled") == "1":
                self.note("effects")
            kind = layer.attrs.get("class", "")
            read = {
                "point": self._marker,
                "line": self._line,
                "polygon": self._fill,
            }[self.family]
            look = read(kind, layer, _properties(layer), seen)
            if look is None:
                self.note("symbol_type")
                spare = self._spare(kind, layer, seen) or spare
                look = self._pattern_outline(kind, layer, seen)
            if look is None or not _seen(look):
                continue
            below = found[-1] if found else None
            if below and self.family == "polygon" and _takes(below, look):
                found[-1] = replace(look, color=below.color, opacity=below.opacity)
            else:
                found.append(look)
        if spare and not any(look.opacity for look in found):
            if found and self.family == "polygon":
                found[0] = replace(found[0], color=spare.color, opacity=spare.opacity)
            else:
                found.insert(0, spare)
        return found

    # --- Sizes ---

    def _pixels(self, found: Mapping[str, str], names: Sequence[str], kind: str) -> float | None:
        name = next((n for n in names if n in found), None)
        value = _number(found.get(name)) if name else None
        if name is None or value is None:
            return None
        value = max(0.0, value)
        unit = found.get(f"{name}_unit", "MM")
        if unit in PIXELS:
            return value * PIXELS[unit]
        self.note("units")
        if kind == "outline" or not self.ground[kind]:
            return HAIRLINE
        largest = GROUND_MARKER if kind == "size" else GROUND_LINE
        return max(HAIRLINE, largest * value / self.ground[kind])

    def _width(self, found: Mapping[str, str], names: Sequence[str], kind: str) -> float:
        pixels = self._pixels(found, names, kind)
        return float(_tidy(min(MAX_WIDTH, max(0.1, pixels)))) if pixels else HAIRLINE

    def _dash(
        self, found: Mapping[str, str], style: str, width: float, cap: str
    ) -> tuple[float, ...]:
        """Dashes and gaps in line widths, as MapLibre takes them."""
        if found.get("use_custom_dash") == "1":
            parts = [_number(part) for part in found.get("customdash", "").split(";", 64)[:64]]
            if None in parts or any(part < 0 for part in parts):  # type: ignore[operator]
                return ()
            unit = found.get("customdash_unit", "MM")
            # A dash on the ground keeps its proportion to a line on the ground.
            line = _number(found.get("line_width"))
            scale = PIXELS[unit] if unit in PIXELS else width / line if line else width
            lengths = [part * scale / width for part in parts]  # type: ignore[operator]
        else:
            lengths = [float(length) for length in PENS.get(style, ())]
        lengths = lengths[: len(lengths) // 2 * 2][:MAX_DASHES]
        if cap == "square":
            # Qt lengthens each dash by the ends, MapLibre only when they are round.
            lengths = [v + 1 if at % 2 == 0 else v - 1 for at, v in enumerate(lengths)]
        lengths = [float(_tidy(min(MAX_DASH, max(0.0, v)))) for v in lengths]
        # Without a gap the line is solid. A dash of 0 is a dot with round ends, else nothing.
        drawn = any(lengths[1::2]) and (cap == "round" or any(lengths[::2]))
        return tuple(lengths) if drawn else ()

    # --- The kinds of symbol layer; None for one that the form can't draw ---

    def _bad_color(self) -> _Look:
        self.note("unreadable")
        return _NOTHING

    def _outline(self, found: Mapping[str, str], seen: float) -> dict[str, Any]:
        """The outline of a fill or a marker; nothing when it isn't seen."""
        color = _color(found.get("outline_color", found.get("color_border")))
        style = found.get("outline_style", found.get("style_border", "solid"))
        if color is None or style == "no" or not _visible(color.alpha * seen):
            return {}
        width = self._width(found, ("outline_width", "width_border"), "outline")
        return {"stroke": self._solid(color, color.alpha * seen), "stroke_width": width}

    def _solid(self, color: _Color, alpha: float) -> str:
        """An outline's colour: the form has no opacity for it, so white is mixed in."""
        if _opacity(alpha) < 1:
            self.note("outline_opacity")
        return color.hex(alpha)

    def _marker(
        self, kind: str, _layer: _Node, found: Mapping[str, str], seen: float
    ) -> _Look | None:
        if kind == "SimpleMarker":
            size = self._pixels(found, ("size",), "size")
            circle = found.get("name", "circle") == "circle"
        elif kind == "EllipseMarker":
            sides = [
                self._pixels(found, (name, "size"), "size")
                for name in ("symbol_width", "symbol_height")
            ]
            size = math.sqrt((sides[0] or 0) * (sides[1] or 0))
            circle = found.get("symbol_name", "circle") == "circle" and sides[0] == sides[1]
        else:
            return None
        if not circle:
            self.note("marker_shape")
        color = _color(found.get("color"))
        if color is None:
            return self._bad_color()
        return _Look(
            color.hex(),
            _opacity(color.alpha * seen),
            size=_radius(size),
            **self._outline(found, seen),
        )

    def _pen(self, found: Mapping[str, str], seen: float) -> dict[str, Any] | None:
        """A simple line; None when its colour can't be read."""
        color = _color(found.get("line_color", found.get("color")))
        if color is None:
            return None
        style = found.get("line_style", found.get("penstyle", "solid"))
        alpha = 0.0 if style == "no" else color.alpha * seen
        width = self._width(found, ("line_width", "width"), "width")
        cap = CAPS.get(found.get("capstyle", "square"), "square")
        offset = _number(found.get("offset", "0")) or 0
        unit = found.get("offset_unit", "MM")
        if offset and unit not in PIXELS:
            self.note("units")
        offset *= PIXELS.get(unit, 0)
        return {
            "color": color,
            "alpha": alpha,
            "width": width,
            "dash": self._dash(found, style, width, cap),
            "cap": cap,
            "join": JOINS.get(found.get("joinstyle", "bevel"), "bevel"),
            # To the right of a line and into a polygon when positive, in both.
            "offset": float(_tidy(max(-MAX_WIDTH, min(MAX_WIDTH, offset)))),
        }

    def _line(
        self, kind: str, _layer: _Node, found: Mapping[str, str], seen: float
    ) -> _Look | None:
        if kind != "SimpleLine":
            return None
        pen = self._pen(found, seen)
        if pen is None:
            return self._bad_color()
        shape = {name: pen[name] for name in ("dash", "cap", "join", "offset")}
        return _Look(pen["color"].hex(), _opacity(pen["alpha"]), size=pen["width"], **shape)

    def _fill(
        self, kind: str, _layer: _Node, found: Mapping[str, str], seen: float
    ) -> _Look | None:
        if kind == "SimpleLine":
            return self._edge(found, seen)
        if kind != "SimpleFill":
            return None
        color = _color(found.get("color"))
        if color is None:
            return self._bad_color()
        style = found.get("style", "solid")
        covers = 0.0 if style == "no" else 1.0
        if style not in ("no", "solid"):
            self.note("symbol_type")
            covers = COVERAGE.get(style, PATTERN)
        look = _Look(
            color.hex(), _opacity(color.alpha * covers * seen), **self._outline(found, seen)
        )
        if not look.stroke:
            return look
        # The pen of a fill has Qt's own ends, square ones.
        dash = self._dash({}, found.get("outline_style", "solid"), look.stroke_width, "square")
        join = JOINS.get(found.get("joinstyle", "bevel"), "bevel")
        return replace(look, dash=dash, join=join)

    def _edge(self, found: Mapping[str, str], seen: float) -> _Look:
        """A line on a polygon: its outline, without a fill."""
        pen = self._pen(found, seen)
        if pen is None:
            return self._bad_color()
        if not _visible(pen["alpha"]):
            return _NOTHING
        color = self._solid(pen["color"], pen["alpha"])
        shape = {name: pen[name] for name in ("dash", "cap", "join", "offset")}
        return _Look(color, 0, stroke=color, stroke_width=pen["width"], **shape)

    def _pattern_outline(self, kind: str, layer: _Node, seen: float) -> _Look | None:
        """The outline of a fill with pictures, which is a symbol of its own inside it."""
        if self.family != "polygon" or kind != "SVGFill":
            return None
        for symbol in layer.all("symbol"):
            for line in reversed(self.layers(symbol)):
                if line.attrs.get("class") == "SimpleLine":
                    look = self._edge(_properties(line), seen)
                    if _seen(look):
                        return look
        return None

    def _spare(self, kind: str, layer: _Node, seen: float) -> _Look | None:
        """A plain look in the colour of a kind that the form can't draw, for a symbol that
        would else show nothing."""
        found = _properties(layer)
        inner = next(
            (_properties(part) for s in layer.all("symbol") for part in self.layers(s)), None
        )
        if inner is not None and kind != "SVGFill":
            color = _color(inner.get("line_color", inner.get("color")))
        else:
            color = _color(found.get("color"))
        if color is None or not _visible(color.alpha * seen):
            return None
        alpha = color.alpha * seen
        if self.family == "polygon":
            if kind in ("CentroidFill", "GeometryGenerator") or kind.endswith("Line"):
                return None
            return _Look(color.hex(), _opacity(alpha * PATTERN))
        if self.family == "line":
            return _Look(color.hex(), _opacity(alpha), size=SPARE_LINE)
        size = self._pixels(found, ("size",), "size")
        return _Look(color.hex(), _opacity(alpha), size=_radius(size)) if size else None


_NOTHING = _Look("#000000", 0)


def _opacity(alpha: float) -> float:
    return round(alpha, 3) if _visible(alpha) else 0


def _visible(alpha: float) -> bool:
    return alpha >= 0.01


def _seen(look: _Look) -> bool:
    return bool(look.opacity or look.stroke)


def _takes(below: _Look, look: _Look) -> bool:
    """Whether an outline by itself can be the one of the look below it: that has none, or
    one that is all covered."""
    if look.opacity:
        return False
    covers = look.stroke_width >= below.stroke_width and not look.dash and not look.offset
    return not below.stroke or (covers and not below.offset)


def _radius(diameter: float | None) -> float:
    return float(_tidy(min(MAX_RADIUS, max(0.5, (diameter or 0) / 2))))


# --- Fields and filters -----------------------------------------------------------------


@dataclass(frozen=True, slots=True)
class _Column:
    name: str
    type: str

    @property
    def kind(self) -> str:
        return attribute_kind(self.type)

    @property
    def whole(self) -> bool:
        return self.type in ("smallint", "integer", "bigint")

    def value(self, text: str) -> str | int | float | None:
        """A value of the file as the tiles hold it; None for one the column can't have."""
        if self.kind == "number":
            value = _number(text)
            if value is None or (self.whole and value != int(value)):
                return None
            if self.whole and re.fullmatch(r"[+-]?\d{1,20}", text.strip(), re.ASCII):
                return int(text)
            return _exact(value)
        if self.kind == "boolean":
            return {"true": "true", "1": "true", "false": "false", "0": "false"}.get(text.lower())
        return text


Condition = tuple[dict[str, Any], list[Any]]
"""A filter of the form, and the MapLibre expression for it (``map-filter.ts``)."""


class _Filters:
    """Conditions on one column. None where the tiles can't answer them simply."""

    def __init__(self, column: _Column) -> None:
        self.attr = column.name
        self.get = ["get", column.name]
        self.type = {"text": "string", "boolean": "boolean", "number": "number"}.get(column.kind)
        if column.type in ("real", "character") or column.type.startswith(
            ("numeric", "character(")
        ):
            self.type = None

    def _when(self, test: Any) -> list[Any]:
        return ["all", ["==", ["typeof", self.get], self.type], test]

    def _usable(self, values: Sequence[Any]) -> bool:
        if self.type is None or not 0 < len(values) <= MAX_RULE_VALUES:
            return False
        if self.type == "string":
            return all(len(value) <= MAX_RULE_TEXT for value in values)
        return all(abs(v) <= MAX_FILTER_INTEGER for v in values if self.type == "number")

    def one_of(self, values: Sequence[Any]) -> Condition | None:
        if not self._usable(values):
            return None
        if self.type == "boolean":
            values = [value == "true" for value in values]
            if len(values) > 1:
                return None
        if len(values) == 1:
            (value,) = values
            test = ["==", self.get, value]
            if self.type == "string":
                test = ["in", self.get, ["literal", [value]]]
            return {"attr": self.attr, "op": "eq", "value": value}, self._when(test)
        rule = {"attr": self.attr, "op": "in", "values": list(values)}
        return rule, self._when(["in", self.get, ["literal", list(values)]])

    def none_of(self, values: Sequence[Any]) -> Condition | None:
        """Any other value, or none."""
        if not self._usable(values) or self.type == "boolean":
            return None
        rule = {"attr": self.attr, "op": "not_in", "values": list(values)}
        test = self._when(["!", ["in", self.get, ["literal", list(values)]]])
        empty = {"attr": self.attr, "op": "is_null"}
        return {"any": [empty, rule]}, ["any", ["==", self.get, None], test]

    def between(self, lower: float, upper: float, first: bool) -> Condition | None:
        """Above ``lower``, or from it on for the first class, up to and with ``upper``."""
        if self.type != "number" or not self._usable([lower, upper]):
            return None
        below = ["<", self.get, lower]
        above = ["!", below if first else ["any", below, ["==", self.get, lower]]]
        within = ["any", ["<", self.get, upper], ["==", self.get, upper]]
        rule = {
            "all": [
                {"attr": self.attr, "op": "ge" if first else "gt", "value": lower},
                {"attr": self.attr, "op": "le", "value": upper},
            ]
        }
        return rule, ["all", self._when(above), self._when(within)]


def _find_column(attr: str, columns: Iterable[Mapping[str, Any]]) -> _Column:
    """The loaded column behind a renderer's field, which is a name or an expression."""
    by_name = {str(c.get("source", c["name"])): c for c in columns}
    attr = attr.strip()
    quoted = re.fullmatch(r'"((?:[^"]|"")+)"', attr)
    for name in (attr, quoted[1].replace('""', '"') if quoted else attr):
        found = by_name.get(name)
        if found is None:  # QGIS finds a field without case too
            alike = [c for n, c in by_name.items() if n.casefold() == name.casefold()]
            found = alike[0] if len(alike) == 1 else None
        if found is not None:
            return _Column(str(found["name"]), str(found["type"]).strip().lower())
    raise _NotCopied("field_missing" if quoted or re.fullmatch(r"\w+", attr) else "expression")


# --- Drawings ---------------------------------------------------------------------------


@dataclass(slots=True)
class _Entry:
    """A category or a class that is drawn."""

    looks: Looks
    label: str = ""
    values: list[Any] = field(default_factory=list)
    other: bool = False
    """The category for every other value."""
    lower: float = 0
    upper: float = 0


@dataclass(slots=True)
class _Drawing:
    look: _Look
    name: str = ""
    filter: Condition | None = None
    categorized: dict[str, Any] | None = None
    graduated: dict[str, Any] | None = None
    legend: bool = True


class _Translation:
    def __init__(
        self, qml: str, family: str, columns: Sequence[Mapping[str, Any]], notes: set[str]
    ) -> None:
        self.notes = notes
        self.family = family
        self.columns = columns
        self.labels: dict[str, str] = {}
        if family not in SYMBOLS:
            raise _NotCopied("symbol_type")
        root = _parse(qml)
        renderer = root.first("renderer-v2")
        if renderer is None:
            raise _NotCopied("unreadable")
        self.root = root
        self.renderer = renderer

    def note(self, code: str) -> None:
        self.notes.add(code)

    def run(self) -> dict[str, Any]:
        kind = self.renderer.attrs.get("type", "")
        make = {
            "singleSymbol": self._single,
            "categorizedSymbol": self._categories,
            "graduatedSymbol": self._classes,
        }.get(kind)
        if make is None:
            raise _NotCopied("rules" if kind == "RuleRenderer" else "renderer")
        self._note_rest()
        opacity = self.root.first("layerOpacity")
        value = _number(opacity.text) if opacity is not None else None
        seen = 1.0 if value is None else min(1.0, max(0.0, value))
        self.symbols = _Symbols(self.renderer, self.family, seen, self.note)
        return self._spec(make())

    def _note_rest(self) -> None:
        """What is beside the symbols and isn't copied."""
        if self.root.attrs.get("labelsEnabled") == "1":
            self.note("labels")
        for name in ("blendMode", "featureBlendMode"):
            node = self.root.first(name)
            if node is not None and node.text.strip() not in ("", "0"):
                self.note("effects")
        effect = self.renderer.first("effect")
        if effect is not None and effect.attrs.get("enabled") == "1":
            self.note("effects")
        if (_number(self.root.attrs.get("symbologyReferenceScale")) or 0) > 0:
            self.note("units")
        for name in ("rotation", "sizescale"):
            node = self.renderer.first(name)
            if node is not None and node.attrs.get("field"):
                self.note("data_defined")

    # --- The renderers ---

    def _single(self) -> list[_Drawing]:
        looks = self.symbols.looks("0")
        if looks is None:
            raise _NotCopied("unreadable")
        return self._stack([self._some(looks)])

    @staticmethod
    def _some(looks: Looks) -> Looks:
        if not looks:
            raise _NotCopied("symbol_type")
        return looks

    def _stack(self, stacks: list[Looks], **settings: Any) -> list[_Drawing]:
        """A drawing for each look of the stack that all share, the top one first."""
        drawings = [_Drawing(look, **settings) for look in reversed(stacks[0])]
        if len(drawings) > MAX_DRAWINGS:
            self.note("symbol_layers")
        for under in drawings[1:]:
            # The legend shows one circle, and joins lines and fills by itself.
            under.legend = self.family != "point"
        return drawings[:MAX_DRAWINGS]

    def _categories(self) -> list[_Drawing]:
        column = _find_column(self.renderer.attrs.get("attr", ""), self.columns)
        group = self.renderer.first("categories")
        nodes = group.all("category") if group is not None else []
        if len(nodes) > MAX_ENTRIES:
            self.note("too_many")
        entries: list[_Entry] = []
        hidden: list[Any] = []
        seen: set[str] = set()
        other_hidden = False
        for node in nodes[:MAX_ENTRIES]:
            items = [node] if "value" in node.attrs else node.all("val")
            looks = self.symbols.looks(node.attrs.get("symbol", ""))
            if looks is None:  # QGIS skips it too
                continue
            drawn = node.attrs.get("render") != "false" and bool(looks)
            texts = [i.attrs.get("value", "") for i in items if i.attrs.get("type") != "NULL"]
            if not any(texts):
                if drawn and not any(entry.other for entry in entries):
                    entries.append(_Entry(looks, node.attrs.get("label", ""), other=True))
                other_hidden = other_hidden or not drawn
                continue
            values = []
            for value in map(column.value, texts):
                # The first category with a value has it.
                if value is not None and _js_text(value) not in seen:
                    seen.add(_js_text(value))
                    values.append(value)
            if drawn and values:
                entries.append(_Entry(looks, node.attrs.get("label", ""), values))
            elif not drawn:
                hidden += values
        if not any(entry.values for entry in entries):
            others = [entry for entry in entries if entry.other]
            if not others or hidden:
                raise _NotCopied("symbol_type" if hidden or other_hidden else "unreadable")
            return self._stack([others[0].looks])
        filters = _Filters(column)
        listed = [value for entry in entries for value in entry.values]

        def own_filter(entry: _Entry) -> Condition | None:
            if entry.other:
                return filters.none_of([*listed, *hidden])
            return filters.one_of(entry.values)

        each = self._one_each(entries, own_filter)
        if each is not None:
            return each
        without = filters.none_of(hidden) if hidden else None
        if hidden and without is None:
            self.note("hidden_values")
        named = [(value, entry) for entry in entries if not entry.other for value in entry.values]
        if len(named) > MAX_CATEGORIES:
            self.note("too_many")
            named = named[:MAX_CATEGORIES]
        other = next((entry for entry in entries if entry.other), None)
        for value, entry in named:
            # A list of values has one label for all of them.
            if len(entry.values) == 1:
                self._label(f"value:{_js_text(value)}", entry.label, _js_text(value))
        if other:
            self._label("other", other.label, "")

        def colored(level: int) -> dict[str, Any]:
            return {
                "attribute": column.name,
                "categories": [
                    {"value": value, "color": entry.looks[level].color} for value, entry in named
                ],
                "otherColor": other.looks[level].color if other else OTHER_COLOR,
            }

        drawings = self._stack([entries[0].looks], filter=without)
        for level, drawing in enumerate(reversed(drawings)):
            drawing.categorized = colored(level)
        return drawings

    def _classes(self) -> list[_Drawing]:
        column = _find_column(self.renderer.attrs.get("attr", ""), self.columns)
        if column.kind != "number":
            raise _NotCopied("renderer")
        group = self.renderer.first("ranges")
        nodes = group.all("range") if group is not None else []
        if len(nodes) > MAX_ENTRIES:
            self.note("too_many")
        entries: list[_Entry] = []
        hidden = 0
        for node in nodes[:MAX_ENTRIES]:
            looks = self.symbols.looks(node.attrs.get("symbol", ""))
            lower, upper = (_number(node.attrs.get(name)) for name in ("lower", "upper"))
            if looks is None or lower is None or upper is None or upper < lower:
                self.note("unreadable")
                continue
            if node.attrs.get("render") == "false" or not looks:
                hidden += 1
                continue
            label = node.attrs.get("label", "")
            entries.append(_Entry(looks, label, lower=_exact(lower), upper=_exact(upper)))
        if not entries:
            raise _NotCopied("symbol_type" if hidden else "unreadable")
        entries.sort(key=lambda entry: (entry.lower, entry.upper))
        for entry in entries:
            entry.label = entry.label or f"{_js_text(entry.lower)} to {_js_text(entry.upper)}"
        filters = _Filters(column)

        def own_filter(entry: _Entry) -> Condition | None:
            return filters.between(entry.lower, entry.upper, entry is entries[0])

        each = self._one_each(entries, own_filter, hidden=hidden > 0)
        if each is not None:
            return each
        if hidden:
            self.note("hidden_values")
        # From an edge on is the next class in Karta, up to and with it is the one before in
        # QGIS. Between whole numbers the same edge can be said from the other side.
        edges: list[int | float] = []
        kept = entries[:1]
        for before, entry in pairwise(entries):
            edge = math.floor(before.upper) + 1 if column.whole else before.upper
            if edges and edge <= edges[-1]:  # no value is in the class before
                kept[-1] = entry
                continue
            edges.append(edge)
            kept.append(entry)
        if len(kept) == 1:
            return self._stack([kept[0].looks])
        if len(kept) > MAX_CLASSES:
            self.note("too_many")
            starts = [len(kept) * part // MAX_CLASSES for part in range(MAX_CLASSES + 1)]
            edges = [edges[start - 1] for start in starts[1:-1]]
            kept = [kept[(a + b - 1) // 2] for a, b in pairwise(starts)]
        else:
            for start, entry in zip(["", *map(_js_text, edges)], kept, strict=True):
                # A range is written by the legend itself; words are the person's own.
                if re.search(r"[^\W\d_]{2}", entry.label) and not re.fullmatch(
                    r"\S+ to \S+", entry.label
                ):
                    self._label(f"class:{start}", entry.label, "")
        drawings = self._stack([kept[0].looks])
        for level, drawing in enumerate(reversed(drawings)):
            drawing.graduated = {
                "attribute": column.name,
                "method": "own",
                "classes": len(kept),
                "ramp": "blues",
                "breaks": edges,
                "colors": [entry.looks[level].color for entry in kept],
                "noDataColor": NO_DATA_COLOR,
            }
        return drawings

    def _one_each(
        self,
        entries: list[_Entry],
        own_filter: Callable[[_Entry], Condition | None],
        hidden: bool = False,
    ) -> list[_Drawing] | None:
        """A drawing for each entry where they differ in more than the main colour.

        None when they are alike, or made so: the entries then share one stack of looks but
        for the colour. ``hidden``: entries are left out that one drawing can't leave out.
        """

        def alike() -> bool:
            stacks = {tuple(look.key() for look in entry.looks) for entry in entries}
            return len(stacks) == 1 and len(entries[0].looks) <= MAX_DRAWINGS

        if alike() and not hidden:
            return None
        conditions = [own_filter(entry) for entry in entries]
        for reduced in (False, True):
            if reduced:
                self._reduce(entries)
                if alike() and not hidden:
                    return None
            if sum(len(e.looks) for e in entries) <= MAX_DRAWINGS and None not in conditions:
                return [
                    drawing
                    for entry, condition in zip(entries, conditions, strict=True)
                    for drawing in self._stack(
                        [entry.looks], name=entry.label.strip()[:MAX_NAME], filter=condition
                    )
                ]
        if alike():
            return None
        self.note("differences")
        ((common, _count),) = Counter(e.looks[0].key() for e in entries).most_common(1)
        if self.family == "polygon" and not common.opacity:
            common = replace(common, opacity=0.25)  # the colours are seen in the fill alone
        for entry in entries:
            entry.looks = [replace(common, color=entry.looks[0].color)]
        return None

    def _reduce(self, entries: list[_Entry]) -> None:
        """Each entry with one look: the top one, of a polygon the top fill and outline."""
        for entry in entries:
            if len(entry.looks) == 1:
                continue
            self.note("symbol_layers")
            top = entry.looks[-1]
            fill = next((look for look in reversed(entry.looks) if look.opacity), None)
            if self.family == "polygon" and fill is not None and not top.opacity:
                top = replace(top, color=fill.color, opacity=fill.opacity)
            entry.looks = [top]

    def _label(self, key: str, label: str, default: str) -> None:
        label = label.strip()[:MAX_LABEL].strip()
        if label and label != default and len(key) <= MAX_LABEL_KEY:
            self.labels[key] = label

    # --- The style ---

    def _zooms(self) -> dict[str, int | float]:
        """From the scales between which the layer is seen. ``minScale`` is the far end."""
        if self.root.attrs.get("hasScaleBasedVisibilityFlag") != "1":
            return {}

        def zoom(name: str) -> int | float | None:
            scale = _number(self.root.attrs.get(name)) or 0
            if scale <= 0:
                return None
            return _tidy(min(24.0, max(0.0, math.log2(279541132 / scale))), 1)

        far, near = zoom("minScale"), zoom("maxScale")
        if far is not None and near is not None and far >= near:
            return {}
        zooms: dict[str, int | float] = {}
        if far:
            zooms["minZoom"] = far
        if near is not None and near < 24:
            zooms["maxZoom"] = near
        if zooms:
            self.note("zooms")
        return zooms

    def _spec(self, drawings: list[_Drawing]) -> dict[str, Any]:
        zooms = self._zooms()
        models = []
        layers: list[dict[str, Any]] = []
        for index, drawing in enumerate(drawings):
            name = drawing.name or f"Drawing {index + 1}"
            model = _model(drawing, self.family, "d" + str(index + 1) if index else "main", name)
            model |= zooms
            models.append(model)
            # The first is on top, so it is written last.
            layers[:0] = _layers(model, drawing, self.family, several=len(drawings) > 1)
        metadata: dict[str, Any] = {"karta:editor": {"version": 2, "drawings": models}}
        if self.labels:
            metadata["karta:legend"] = {"labels": self.labels}
        return {"layers": layers, "metadata": metadata}


# --- As the panel writes them (model.ts, lines.ts) ----------------------------------------

_USUAL = {"line": ("round", "round"), "outline": ("butt", "miter")}


def _line_look(look: _Look, kind: str) -> dict[str, Any] | None:
    cap, join = _USUAL[kind]
    tidy: dict[str, Any] = {}
    if look.dash:
        tidy["dash"] = [_tidy(length) for length in look.dash]
    if look.cap and look.cap != cap:
        tidy["cap"] = look.cap
    if look.join and look.join != join:
        tidy["join"] = look.join
    if look.offset:
        tidy["offset"] = _tidy(look.offset)
    return tidy or None


def _model(drawing: _Drawing, family: str, drawing_id: str, name: str) -> dict[str, Any]:
    look = drawing.look
    model: dict[str, Any] = {
        "id": drawing_id,
        "name": name,
        "mark": "shape",
        "filter": drawing.filter[0] if drawing.filter else None,
        "legend": drawing.legend,
        "kind": "categorized"
        if drawing.categorized
        else "graduated"
        if drawing.graduated
        else "simple",
        "color": look.color,
        "opacity": _tidy(look.opacity, 3),
        "strokeColor": look.stroke or ("#ffffff" if family == "point" else look.color),
        "strokeWidth": _tidy(look.stroke_width) if look.stroke else 0,
        "lineWidth": _tidy(look.size) if family == "line" else 2,
        "radius": _tidy(look.size) if family == "point" else 5,
        "categorized": drawing.categorized,
        "graduated": drawing.graduated,
        "label": None,
        "icon": None,
    }
    part = {"line": "line", "polygon": "outline"}.get(family)
    line = _line_look(look, part) if part else None
    if part and line:
        model[part] = line
    return model


def _categorized_color(settings: Mapping[str, Any]) -> Any:
    categories = settings["categories"]
    if not categories:
        return settings["otherColor"]
    numeric = all(
        isinstance(c["value"], int) and abs(c["value"]) <= MAX_SAFE_INTEGER for c in categories
    )
    get = ["get", settings["attribute"]]
    pairs = [
        item
        for c in categories
        for item in (c["value"] if numeric else _js_text(c["value"]), c["color"])
    ]
    return ["match", get if numeric else ["to-string", get], *pairs, settings["otherColor"]]


def _graduated_color(settings: Mapping[str, Any]) -> Any:
    get = ["get", settings["attribute"]]
    first, *others = settings["colors"]
    stops = [item for pair in zip(settings["breaks"], others, strict=True) for item in pair]
    step = ["step", ["to-number", get], first, *stops]
    return ["case", ["==", get, None], settings["noDataColor"], step]


def _with_look(layer: dict[str, Any], look: Mapping[str, Any] | None) -> dict[str, Any]:
    if not look:
        return layer
    layout = dict(layer.get("layout") or {})
    paint = dict(layer["paint"])
    for key, prop in (("cap", "line-cap"), ("join", "line-join")):
        if key in look:
            layout[prop] = look[key]
    for key, prop in (("dash", "line-dasharray"), ("offset", "line-offset")):
        if key in look:
            paint[prop] = look[key]
    return {**layer, **({"layout": layout} if layout else {}), "paint": paint}


def _layers(
    model: Mapping[str, Any], drawing: _Drawing, family: str, *, several: bool
) -> list[dict[str, Any]]:
    color: Any = model["color"]
    if model["categorized"]:
        color = _categorized_color(model["categorized"])
    elif model["graduated"]:
        color = _graduated_color(model["graduated"])
    layers: list[dict[str, Any]]
    if family == "point":
        layers = [
            {
                "id": "circle",
                "type": "circle",
                "paint": {
                    "circle-radius": model["radius"],
                    "circle-color": color,
                    "circle-opacity": model["opacity"],
                    "circle-stroke-width": model["strokeWidth"],
                    "circle-stroke-color": model["strokeColor"],
                },
            }
        ]
    elif family == "line":
        line = {
            "id": "line",
            "type": "line",
            "layout": {"line-cap": "round", "line-join": "round"},
            "paint": {
                "line-color": color,
                "line-width": model["lineWidth"],
                "line-opacity": model["opacity"],
            },
        }
        layers = [_with_look(line, model.get("line"))]
    else:
        fill = {
            "id": "fill",
            "type": "fill",
            "paint": {"fill-color": color, "fill-opacity": model["opacity"]},
        }
        outline = {
            "id": "outline",
            "type": "line",
            "paint": {"line-color": model["strokeColor"], "line-width": model["strokeWidth"]},
        }
        layers = [fill, _with_look(outline, model.get("outline"))]
    metadata: dict[str, Any] = {}
    if several:
        metadata["karta:drawing"] = model["name"]
    if not model["legend"]:
        metadata["karta:in-legend"] = False
    for layer in layers:
        if model["id"] != "main":
            layer["id"] = f"{model['id']}-{layer['id']}"
        if drawing.filter:
            layer["filter"] = drawing.filter[1]
        if "minZoom" in model:
            layer["minzoom"] = model["minZoom"]
        if "maxZoom" in model:
            layer["maxzoom"] = model["maxZoom"]
        if metadata:
            layer["metadata"] = metadata
    return layers


# --- All together -------------------------------------------------------------------------


def _check(spec: dict[str, Any]) -> None:
    """What the server and the database refuse. They would not draw the layer, or not take it."""
    text = json.dumps(spec["metadata"]["karta:editor"], ensure_ascii=False, separators=(",", ":"))
    if len(text.encode("utf-8")) > MAX_EDITOR_BYTES:
        raise _NotCopied("too_many")
    # Every number finite, and no zero character, which jsonb can't hold.
    if "\\u0000" in json.dumps(spec, allow_nan=False):
        raise _NotCopied("unreadable")
    ids = [layer["id"] for layer in spec["layers"]]
    if not ids or len(set(ids)) != len(ids):
        raise _NotCopied("unreadable")


def translate(
    qml: str, family: str, columns: Sequence[Mapping[str, Any]]
) -> tuple[dict[str, Any] | None, list[str]]:
    """A QGIS style as Karta's for a layer, and the codes of what is not copied (``NOTES``).

    ``family`` is ``point``, ``line`` or ``polygon``. ``columns`` are the loaded table's:
    ``name``, ``type`` as PostgreSQL writes it, and ``source``, the field's name in the file,
    where that is another. Without a style the layer keeps Karta's own, and the one code
    says why.
    """
    notes: set[str] = set()
    try:
        spec = _Translation(qml, family, columns, notes).run()
        _check(spec)
    except _NotCopied as e:
        return None, [e.note]
    return spec, [note for note in NOTES if note in notes]
