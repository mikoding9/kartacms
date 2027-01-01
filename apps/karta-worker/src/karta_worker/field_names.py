"""Everywhere the catalogue names a layer's field (D-178).

A rename must reach every one of these places, and a remove must know of them.
:data:`FIELD_COLUMNS` lists them; :data:`OTHER_COLUMNS` lists the catalogue's
columns that could hold a field's name by their type, and don't. A test compares
both with the database, so a new column has to be put in one of them.

Styles are read as MapLibre reads them, in both of its syntaxes: expressions,
and the older filters, functions and ``{field}`` text. ``styleColumns`` in the
server's ``registry/columns.ts`` finds the same names; the shared cases are in
``packages/schemas/rules/fixtures/style_fields.json``.
"""

from __future__ import annotations

import re
from collections.abc import Callable
from typing import Any

__all__ = [
    "FIELD_COLUMNS",
    "OTHER_COLUMNS",
    "map_style",
    "rename_in_design",
    "rename_in_interaction",
    "rename_in_rule",
    "rename_in_style",
    "rule_attributes",
    "style_columns",
]

# (table, column) in the karta schema -> what names the field there. The code that
# changes each is in tasks/layer_fields.py.
FIELD_COLUMNS: dict[tuple[str, str], str] = {
    ("layers", "attributes"): "the layer's fields",
    ("layers", "fields"): "field settings",
    ("layers", "popup_title"): "popup title",
    ("layers", "search_attributes"): "search",
    ("layers", "time_attribute"): "time",
    ("layers", "feature_id_column"): "feature id",
    ("styles", "spec"): "styles",
    ("map_layers", "filter"): "map filters",
    ("map_layers", "interaction"): "texts of popups and labels on maps",
    ("map_layers", "style"): "styles of one map alone",
    ("maps", "design"): "numbers, charts and filters on maps' pages",
    ("permissions", "row_filter"): "row rules",
    ("feature_edits", "before"): "edit history",
    ("feature_edits", "after"): "edit history",
    # The rule an export was made under is compared with today's (D-113), and a
    # failed export can be tried again with its own filters and fields.
    ("exports", "access_rule"): "exports",
    ("exports", "filters"): "exports",
    ("exports", "attributes"): "exports",
    ("attachments", "id_column"): "attachments",
    ("attachment_imports", "id_column"): "imports of photos",
    ("attachment_imports", "field"): "imports of photos",
}

# Columns of a type that could name a field, which don't, or which record what
# was so at the time. Every json and array column of the karta schema, and every
# text column of `layers` and of a table with a layer_id, is here or above.
OTHER_COLUMNS: dict[tuple[str, str], str] = {
    ("layers", "editing"): "an admin's decision on a registered table, which no job renames",
    ("layers", "slug"): "the layer's name in addresses",
    ("layers", "source_schema"): "a schema",
    ("layers", "source_table"): "a table",
    ("layers", "geometry_column"): "the geometry is not a field",
    ("layers", "geometry_type"): "a type",
    ("layers", "primary_key"): "the key is not a field",
    ("layers", "raster"): "rasters have no fields",
    ("layers", "extent"): "coordinates",
    ("layers", "title"): "text for people",
    ("layers", "description"): "text for people",
    ("layers", "attribution"): "text for people",
    ("layers", "licence"): "text for people",
    ("layers", "keywords"): "text for people",
    ("layers", "contact"): "text for people",
    ("layers", "thumbnail_type"): "a media type",
    ("feature_edits", "source_table"): "a table",
    ("feature_edits", "key_name"): "an API key",
    ("feature_edits", "key_prefix"): "an API key",
    ("recipes", "recipe"): "names fields of its sources: after a rename there the next run says so",
    ("recipes", "source_state"): "revisions by layer id",
    ("recipes", "step_counts"): "numbers",
    ("recipes", "stopped"): "a reason",
    ("recipes", "last_run"): "what custom tools got and said in the last run, which is over",
    ("tools", "manifest"): "a custom tool's own words: it knows no layer",
    ("recipe_sources", "title"): "text for people",
    ("layer_schedules", "url"): "a web address",
    ("layer_schedules", "header_name"): "a request header",
    ("layer_schedules", "etag"): "an answer's header",
    ("layer_schedules", "last_modified"): "an answer's header",
    ("layer_schedules", "content_sha256"): "a hash",
    ("layer_schedules", "last_error"): "text for people",
    ("layer_schedules", "hatchet_run_id"): "an id",
    ("webhooks", "layer_ids"): "layers",
    ("webhooks", "events"): "kinds of events",
    ("webhook_deliveries", "payload"): "a layer or map, by id and title",
    ("styles", "name"): "text for people",
    ("map_layers", "below"): "a part of the basemap",
    ("builds", "storage_key"): "a storage key",
    ("builds", "tiles_key"): "a storage key",
    ("builds", "source_table"): "a table",
    ("builds", "bounds"): "coordinates",
    ("builds", "encoding"): "a raster's values",
    ("tile_cache", "etag"): "a hash",
    ("retired_tables", "schema_name"): "a schema",
    ("retired_tables", "table_name"): "a table",
    ("exports", "crs"): "a coordinate system",
    ("exports", "storage_key"): "a storage key",
    ("exports", "filename"): "a file name",
    ("feature_edits", "feature_id"): "a feature's id",
    ("attachments", "source_table"): "a table",
    ("attachments", "feature_id"): "a feature's id",
    ("attachments", "filename"): "a file name",
    ("attachments", "content_type"): "a media type",
    ("attachments", "caption"): "text for people",
    ("attachments", "original_key"): "a storage key",
    ("attachments", "large_key"): "a storage key",
    ("attachments", "small_key"): "a storage key",
    ("attachments", "error"): "text for people",
    ("attachments", "content_hash"): "a hash",
    ("attachment_imports", "source_table"): "a table",
    ("attachment_imports", "filename"): "a file name",
    ("attachment_imports", "error"): "text for people",
    ("attachment_import_files", "value_names"): "what a field may say, not its name",
    ("attachment_import_files", "folder_names"): "what a field may say, not its name",
    ("attachment_import_files", "file_names"): "file names",
    ("maps", "opened_layer_ids"): "ids",
    ("maps", "view"): "a position",
    ("maps", "groups"): "groups of layers",
    ("maps", "keywords"): "text for people",
    ("map_drafts", "doc"): "unsaved: the editor shows which of its filters no longer work",
    ("map_versions", "doc"): "what the map was then: a restore keeps a filter that no longer works",
    ("map_versions", "pictures"): "file names",
    ("map_teams", "granted_layer_ids"): "ids",
    ("instance_settings", "value"): "settings of the instance",
    ("remote_sources", "url"): "remote layers have no fields here",
    ("remote_sources", "url_template"): "remote layers have no fields here",
    ("remote_sources", "options"): "remote layers have no fields here",
    ("remote_sources", "header_rules"): "remote layers have no fields here",
    ("remote_sources", "query_rules"): "remote layers have no fields here",
    ("jobs", "type"): "a job type",
    ("jobs", "payload"): "what was asked then",
    ("jobs", "result"): "what was done then",
    ("jobs", "error"): "what was said then",
    ("jobs", "hatchet_run_id"): "an id",
    ("audit_events", "details"): "what was done then",
}

Name = Callable[[str], str]


# --- Row rules and map filters ------------------------------------------------------


def _map_rule(node: Any, name: Name) -> Any:
    if isinstance(node, dict):
        return {
            key: name(value) if key == "attr" and isinstance(value, str) else _map_rule(value, name)
            for key, value in node.items()
        }
    if isinstance(node, list):
        return [_map_rule(item, name) for item in node]
    return node


def rule_attributes(rule: Any) -> set[str]:
    """Every attribute a row rule names (its conditions' ``attr``), at any depth."""
    return _collect(_map_rule, rule)


def rename_in_rule(rule: Any, old: str, new: str) -> Any:
    """The rule with the attribute's new name; its values are never touched."""
    return _map_rule(rule, lambda n: new if n == old else n)


# --- Popups and labels on maps (D-206) -----------------------------------------------


def rename_in_interaction(settings: Any, old: str, new: str) -> Any:
    """What a click and the pointer do, with the field's new name in ``{field}``."""
    if not isinstance(settings, dict):
        return settings
    return {
        key: _tokens(value, lambda n: new if n == old else n) if key in ("text", "label") else value
        for key, value in settings.items()
    }


# --- Numbers, charts and filters on a map's page (D-211) -------------------------------

DATA_BLOCKS = frozenset({"number", "chart", "filter"})


def rename_in_design(design: Any, layer_id: str, old: str, new: str) -> Any:
    """The design with the field's new name in the blocks that read this layer."""

    def name(value: Any) -> Any:
        return new if value == old else value

    def block(node: Any) -> Any:
        if not isinstance(node, dict) or node.get("type") not in DATA_BLOCKS:
            return node
        out = dict(node)
        if node.get("layer") == layer_id:
            out |= {key: name(node[key]) for key in ("field", "by") if key in node}
            if isinstance(node.get("measure"), dict) and "field" in node["measure"]:
                out["measure"] = {**node["measure"], "field": name(node["measure"]["field"])}
        if isinstance(node.get("also"), list):
            out["also"] = [
                {**o, "field": name(o.get("field"))} if o.get("layer") == layer_id else o
                for o in node["also"]
            ]
        return out

    if not isinstance(design, dict) or not isinstance(design.get("panels"), list):
        return design
    return {
        **design,
        "panels": [
            {**panel, "blocks": [block(b) for b in panel.get("blocks", [])]}
            for panel in design["panels"]
        ],
    }


# --- Styles ---------------------------------------------------------------------------

EDITOR_KEY = "karta:editor"


def is_editor_attribute_key(key: str) -> bool:
    """Whether a key in the visual editor's model names an attribute.

    The model is in web/src/styles/model.ts, version 1 and each drawing of
    version 2 (D-229): ``attribute`` in the categorized, graduated, label and
    size settings, any key ending in ``Attribute``, and ``attr`` in the
    conditions of a drawing's filter, which is a row rule. ``isEditorAttributeKey``
    in the server's registry/columns.ts says the same.
    """
    return key in ("attribute", "attr") or key.endswith("Attribute")


# Expressions that read a feature's property. With a third argument they read an
# object given to them instead, which may be the feature's own properties.
_PROPERTY_EXPRESSIONS = frozenset({"get", "has"})
# Expressions whose arguments are data: a list in it is not an expression.
_DATA_EXPRESSIONS = frozenset({"literal", "within", "distance"})
_COMPARISONS = frozenset({"==", "!=", ">", ">=", "<", "<="})
# The older filters that name a property first.
_LEGACY_TESTS = _COMPARISONS | {"in", "!in", "has", "!has"}
_LEGACY_GROUPS = frozenset({"all", "any", "none"})
# Not properties, in the older filters.
_LEGACY_SPECIAL = frozenset({"$type", "$id"})
# The properties whose text may hold {field} (`tokens` in MapLibre's style spec).
_TOKEN_PROPERTIES = frozenset({"text-field", "icon-image"})
_TOKEN = re.compile(r"\{([^{}]+)\}")


def _expression(node: Any, name: Name) -> Any:
    if isinstance(node, dict):  # the options of format, number-format, collator
        return {key: _expression(value, name) for key, value in node.items()}
    if not isinstance(node, list) or not node:
        return node
    op = node[0] if isinstance(node[0], str) else None
    if op in _DATA_EXPRESSIONS:
        return node
    if (
        op in _PROPERTY_EXPRESSIONS
        and (len(node) == 2 or node[2:] == [["properties"]])
        and isinstance(node[1], str)
    ):
        return [op, name(node[1]), *node[2:]]
    if op == "match":
        # ["match", input, label, output, …, fallback]: a label may be a list of values.
        last = len(node) - 1
        return [
            item if i % 2 == 0 and 0 < i < last else _expression(item, name)
            for i, item in enumerate(node)
        ]
    return [_expression(item, name) for item in node]


def _filter_syntax(node: Any) -> str:
    """``expression``, ``legacy`` or ``neutral``: MapLibre's ``classifyFilter``."""
    if isinstance(node, bool):
        return "neutral"
    if not isinstance(node, list) or not node:
        return "legacy"
    op, size = node[0], len(node)
    if op == "has":
        if size < 2 or node[1] in ("$id", "$type"):
            return "legacy"
        return "neutral" if size == 2 else "expression"
    if op == "in":
        modern = size >= 3 and (not isinstance(node[1], str) or isinstance(node[2], list))
        return "expression" if modern else "legacy"
    if op in ("!in", "!has", "none"):
        return "legacy"
    if isinstance(op, str) and op in _COMPARISONS:
        modern = size != 3 or isinstance(node[1], list) or isinstance(node[2], list)
        return "expression" if modern else "legacy"
    if op in ("any", "all"):
        kinds = {_filter_syntax(child) for child in node[1:]}
        if "expression" in kinds:
            return "expression"
        return "legacy" if "legacy" in kinds else "neutral"
    return "expression"


def _legacy_filter(node: Any, name: Name) -> Any:
    if not isinstance(node, list) or not node or not isinstance(node[0], str):
        return node
    if node[0] in _LEGACY_GROUPS:
        return [node[0], *(_legacy_filter(child, name) for child in node[1:])]
    if (
        node[0] in _LEGACY_TESTS
        and len(node) > 1
        and isinstance(node[1], str)
        and node[1] not in _LEGACY_SPECIAL
    ):
        return [node[0], name(node[1]), *node[2:]]
    return node


def _filter(node: Any, name: Name) -> Any:
    if _filter_syntax(node) == "legacy":
        return _legacy_filter(node, name)
    return _expression(node, name)


def _tokens(text: Any, name: Name) -> Any:
    if not isinstance(text, str):
        return text
    return _TOKEN.sub(lambda m: "{" + name(m[1]) + "}", text)


def _function(value: dict[str, Any], tokens: bool, name: Name) -> dict[str, Any]:
    """An older function: ``{"property": name, "stops": [...]}``, or stops by zoom alone."""
    out = dict(value)
    if isinstance(value.get("property"), str):
        out["property"] = name(value["property"])
    elif tokens and isinstance(value.get("stops"), list):
        out["stops"] = [
            [stop[0], _tokens(stop[1], name), *stop[2:]]
            if isinstance(stop, list) and len(stop) >= 2
            else stop
            for stop in value["stops"]
        ]
    return out


def _property(key: str, value: Any, name: Name) -> Any:
    tokens = key in _TOKEN_PROPERTIES
    if isinstance(value, dict):
        return _function(value, tokens, name)
    if isinstance(value, str):
        return _tokens(value, name) if tokens else value
    return _expression(value, name)


def _style_layer(layer: Any, name: Name) -> Any:
    if not isinstance(layer, dict):
        return layer
    out = dict(layer)
    if "filter" in layer:
        out["filter"] = _filter(layer["filter"], name)
    for group in ("layout", "paint"):
        if isinstance(layer.get(group), dict):
            out[group] = {k: _property(k, v, name) for k, v in layer[group].items()}
    return out


def _editor(node: Any, name: Name) -> Any:
    if isinstance(node, dict):
        return {
            key: name(value)
            if is_editor_attribute_key(key) and isinstance(value, str) and value
            else _editor(value, name)
            for key, value in node.items()
        }
    if isinstance(node, list):
        return [_editor(item, name) for item in node]
    return node


def map_style(spec: Any, name: Name) -> Any:
    """A copy of the style with each field's name passed through ``name``."""
    if not isinstance(spec, dict):
        return spec
    out = dict(spec)
    if isinstance(spec.get("layers"), list):
        out["layers"] = [_style_layer(layer, name) for layer in spec["layers"]]
    metadata = spec.get("metadata")
    if isinstance(metadata, dict) and EDITOR_KEY in metadata:
        out["metadata"] = {**metadata, EDITOR_KEY: _editor(metadata[EDITOR_KEY], name)}
    return out


def _collect(walk: Callable[[Any, Name], Any], node: Any) -> set[str]:
    found: set[str] = set()

    def note(name: str) -> str:
        found.add(name)
        return name

    walk(node, note)
    return found


def style_columns(spec: Any) -> set[str]:
    """The attributes a style reads, and those the visual editor's settings name."""
    return _collect(map_style, spec)


def rename_in_style(spec: Any, old: str, new: str) -> Any:
    """The style with the field's new name wherever it reads the field."""
    return map_style(spec, lambda n: new if n == old else n)
