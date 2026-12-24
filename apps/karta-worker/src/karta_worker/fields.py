"""The fields people define on uploaded layers: their types and names (D-178, D-179).

``karta-app`` checks the same rules before it records a job
(``registry/field-names.ts``); the worker decides, under the layer's lock.
"""

from __future__ import annotations

from collections.abc import Iterable

from psycopg import sql

__all__ = [
    "COLUMN_TYPES",
    "MAX_FIELDS",
    "MAX_NAME_BYTES",
    "FieldError",
    "check_name",
    "column_sql",
    "name_taken",
]

# A field's type -> (the column's type, its name in `layers.attributes`: format_type).
COLUMN_TYPES: dict[str, tuple[str, str]] = {
    "text": ("text", "text"),
    "integer": ("bigint", "bigint"),
    "decimal": ("double precision", "double precision"),
    "boolean": ("boolean", "boolean"),
    "date": ("date", "date"),
    "datetime": ("timestamptz", "timestamp with time zone"),
}
MAX_FIELDS = 200
"""Without the key and the geometry."""
MAX_NAME_BYTES = 63
"""PostgreSQL cuts a longer identifier short without an error."""

# PostgreSQL has these on every table; the older style filters read $type and $id
# as the feature's own; __karta_ is for columns the tile queries add.
_RESERVED = frozenset({"ctid", "xmin", "xmax", "cmin", "cmax", "tableoid", "$type", "$id"})
_RESERVED_PREFIX = "__karta_"


class FieldError(Exception):
    """A failure with a message for people."""


def check_name(name: str) -> None:
    """Refuse a name no field may have, in plain words."""
    if not name.strip():
        raise FieldError("A field needs a name.")
    if len(name.encode("utf-8", "surrogatepass")) > MAX_NAME_BYTES:
        raise FieldError(f"A field's name can have at most {MAX_NAME_BYTES} bytes.")
    # { and } mark a field in a label's text, so a name with them can't be used there.
    if any(ord(c) < 32 or 127 <= ord(c) < 160 or 0xD800 <= ord(c) < 0xE000 for c in name) or (
        "{" in name or "}" in name
    ):
        raise FieldError(f"\"{name}\" has a character that a field's name can't have.")
    if name in _RESERVED or name.startswith(_RESERVED_PREFIX):
        raise FieldError(f'"{name}" is a reserved name. Choose another.')


def column_sql(name: str, field_type: str) -> sql.Composed:
    """A column definition: nullable and without a default, so adding it rewrites nothing."""
    return sql.SQL("{} {}").format(sql.Identifier(name), sql.SQL(COLUMN_TYPES[field_type][0]))


def name_taken(name: str, names: Iterable[str]) -> bool:
    """Whether one of the names is the same but for its case."""
    return name.casefold() in {other.casefold() for other in names}
