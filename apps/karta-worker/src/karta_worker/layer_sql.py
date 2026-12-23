"""The ``SELECT`` that reads a layer's source table for ``ogr2ogr`` (D-077, D-097).

Shared by builds (``vector_tile_build``) and exports (``export``). The statement
is composed with ``psycopg.sql`` (rule 14): every name is an identifier, every
constant a quoted literal, and it reads only the registered attributes.

Type handling, as live tiles render properties:

- integers, floats, booleans and text-like columns keep their type;
- every other type goes through its text output (numeric ``'12.50'``, dates,
  ``uuid``, arrays ``'{a,b}'``), json/jsonb as their JSON text;
- dates come out in ISO form and timestamps in UTC: the tool's session sets
  ``DateStyle=ISO`` and ``TimeZone=UTC`` (:func:`utc_pgoptions`), as
  karta-app's sessions do.
"""

from __future__ import annotations

import re
from collections.abc import Mapping, Sequence
from typing import Any

from psycopg import sql

__all__ = [
    "INTEGER_TYPES",
    "NATIVE_TYPES",
    "LayerSqlError",
    "is_native",
    "select_sql",
    "utc_pgoptions",
]

INTEGER_TYPES = frozenset({"smallint", "integer", "bigint"})
# Written with their own type (by ST_AsMVT and by ogr2ogr); everything else goes
# through its text output, which ::text reproduces.
NATIVE_TYPES = INTEGER_TYPES | {"real", "double precision", "boolean", "text"}
_TEXT_LIKE = re.compile(r"^(character varying|character|varchar|char|name)(\(\d+\))?$")


class LayerSqlError(ValueError):
    """The layer cannot be read: no source table or geometry. The message is plain words."""


def is_native(pg_type: str) -> bool:
    return pg_type in NATIVE_TYPES or bool(_TEXT_LIKE.match(pg_type))


def utc_pgoptions(pg_env: Mapping[str, str]) -> dict[str, str]:
    """A tool's libpq environment with ``TimeZone=UTC`` and ISO dates added to ``PGOPTIONS``.

    Both as karta-app's sessions have them, whatever the database's own settings.
    """
    options = f"{pg_env.get('PGOPTIONS', '')} -c TimeZone=UTC -c DateStyle=ISO".strip()
    return {**pg_env, "PGOPTIONS": options}


def select_sql(
    layer: Mapping[str, Any],
    *,
    attributes: Sequence[Mapping[str, Any]] | None = None,
    srid: int = 4326,
    id_column: str | None = None,
    id_alias: str | None = None,
    extra_columns: Sequence[str] = (),
    geometry_alias: str,
    where: Sequence[sql.Composable] = (),
    skip_empty_geometry: bool = False,
) -> sql.Composed:
    """``SELECT <attributes>, ST_Force2D(ST_Transform(geom, srid)) FROM source t WHERE …``.

    - ``attributes``: the registered attributes to read, in order (default: all).
    - ``id_column`` / ``id_alias``: that attribute is written under the alias,
      unconverted (a build's ``__karta_fid``).
    - ``extra_columns``: names read as they are, before the attributes (an
      export's feature id when it is not a registered attribute).
    - ``where``: conditions on alias ``t``, joined with AND (compiled rules).
    - ``skip_empty_geometry``: leave out rows with no or an empty geometry.
    """
    schema, table = layer.get("source_schema"), layer.get("source_table")
    geom = layer.get("geometry_column")
    if not schema or not table or not geom:
        raise LayerSqlError("The layer has no source table with a geometry to read.")
    if attributes is None:
        attributes = layer.get("attributes") or []
    columns: list[sql.Composable] = [
        sql.SQL("t.{}").format(sql.Identifier(name)) for name in extra_columns
    ]
    for attr in attributes:
        name, pg_type = str(attr["name"]), str(attr.get("type") or "")
        column = sql.SQL("t.{}").format(sql.Identifier(name))
        if id_alias is not None and name == id_column:
            columns.append(sql.SQL("{} AS {}").format(column, sql.Identifier(id_alias)))
        elif is_native(pg_type):
            columns.append(column)
        else:
            columns.append(sql.SQL("{}::text AS {}").format(column, sql.Identifier(name)))
    geometry = sql.SQL("t.{}").format(sql.Identifier(geom))
    columns.append(
        sql.SQL("ST_Force2D(ST_Transform({}, {})) AS {}").format(
            geometry, sql.Literal(int(srid)), sql.Identifier(geometry_alias)
        )
    )
    conditions: list[sql.Composable] = []
    if skip_empty_geometry:
        conditions.append(
            sql.SQL("{} IS NOT NULL AND NOT ST_IsEmpty({})").format(geometry, geometry)
        )
    conditions.extend(where)
    statement = sql.SQL("SELECT {} FROM {} t").format(
        sql.SQL(", ").join(columns), sql.Identifier(schema, table)
    )
    if conditions:
        statement = sql.SQL("{} WHERE {}").format(statement, sql.SQL(" AND ").join(conditions))
    return statement
