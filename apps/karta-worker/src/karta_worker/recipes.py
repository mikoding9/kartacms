"""Recipes: how a layer is made from other layers (D-253), checked and compiled to SQL.

A recipe reaches the worker as JSON. :func:`read_recipe` checks its shape, as
``packages/schemas/recipes/recipe.schema.json`` has it; :func:`plan` checks it against the
layers it names, never against what the payload says about them, and follows the fields and
the geometry family from step to step. The rest of the module composes the statement of
each step.

Working tables have fixed columns: ``fid``, ``geom`` (WGS84, 2D, valid, never empty) and
one per field, ``c1``, ``c2``…, so that no name a person chose meets one of ours. The names
come back in :func:`result_sql`. Rule 14: every name is a ``sql.Identifier``, every value a
``sql.Literal`` with a fixed cast, and nothing in a recipe becomes SQL text.

A raster has no working table (D-261): its steps, ``slope`` and ``contours``, and what
``zonal`` and ``custom`` do with one, are GDAL's or a tool's work
(:mod:`karta_worker.recipe_raster`, ``tasks/recipe_run.py``). They meet here again as a table
of what came out, which :func:`loaded_sql` and :func:`zonal_sql` read.

Results are the same for the same data: sums go through ``numeric``, unions are in a fixed
order, and a choice between features ends with the lowest feature id.
"""

from __future__ import annotations

import logging
import re
from collections.abc import Iterable, Mapping, Sequence
from dataclasses import dataclass, field, replace
from itertools import count, pairwise
from typing import Annotated, Any, Literal
from uuid import UUID

from psycopg import sql
from pydantic import BaseModel, ConfigDict, Field, ValidationError

from karta_worker.fields import FieldError, check_name, name_taken
from karta_worker.grants import FID_COLUMN
from karta_worker.rules import RuleError, RuleLayer, attribute_kind, compile_rule
from karta_worker.tool_client import ToolError, check_params

__all__ = [
    "BAND",
    "GEOMETRY_COLUMN",
    "MAX_LAYERS",
    "Carried",
    "Plan",
    "RasterLayer",
    "Recipe",
    "RecipeError",
    "Source",
    "Stage",
    "all_fields",
    "file_fields",
    "file_sql",
    "geometry_family",
    "is_near",
    "large_sql",
    "loaded_sql",
    "mask_sql",
    "near_sql",
    "plan",
    "read_recipe",
    "read_sql",
    "result_sql",
    "step_layers",
    "step_sql",
    "tool_type",
    "wrong_shapes_sql",
    "zonal_sql",
    "zones_sql",
]

GEOMETRY_COLUMN = "geom"
MAX_LAYERS = 10

# No error names a field, a title or an id of a layer that is read: whoever can see the
# made layer sees the job, and may not see that layer.
LACKS = "A field that this step uses is not there."
OTHER_LACKS = "The other layer no longer has a field that this step uses."
NEEDS_SHAPES = "This step needs points, lines or areas. Add contours before it."
NEEDS_RASTER = "This step works on a raster, and there are points, lines or areas here."
SHAPE_LAYER = "This step needs a layer with points, lines or areas, not a raster."
CLASSES = "The numbers of this raster are classes, such as kinds of land cover, not measurements."
ENDS_IN_RASTER = (
    "A layer can't be made from a raster as it is. Add contours as the last raster step."
)
RULE_MISFIT = "The condition doesn't fit the fields. Open the recipe to see why."

log = logging.getLogger(__name__)


class RecipeError(Exception):
    """A failure with a message for people.

    ``step`` counts from 1; None is the source layer or the recipe as a whole. ``stopped``
    is the reason to keep in ``karta.recipes`` when no later run can do better.
    """

    def __init__(
        self,
        message: str,
        *,
        step: int | None = None,
        tool: str | None = None,
        stopped: str | None = None,
    ) -> None:
        super().__init__(message if step is None else f"Step {step} ({tool}): {message}")
        self.step = step
        self.stopped = stopped


# --- The shape (recipe.schema.json) ----------------------------------------------------

Relation = Literal["intersects", "within", "contains", "near"]
Name = Annotated[str, Field(min_length=1, max_length=63)]
Distance = Annotated[float, Field(gt=0, le=1_000_000, allow_inf_nan=False)]


class _Model(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)


class Take(_Model):
    field: Name
    as_: Name = Field(alias="as")


class Stat(_Model):
    op: Literal["count", "sum", "avg", "min", "max"]
    field: Name | None = None
    as_: Name = Field(alias="as")


class _Other(_Model):
    # From JSON, so a UUID is text here.
    layer: Annotated[UUID, Field(strict=False)]
    where: dict[str, Any] | None = None


class _Related(_Other):
    relation: Relation
    distance: Distance | None = None


class FilterStep(_Model):
    tool: Literal["filter"]
    where: dict[str, Any]


class BufferStep(_Model):
    tool: Literal["buffer"]
    distance: Distance


class ClipStep(_Other):
    tool: Literal["clip"]


class EraseStep(_Other):
    tool: Literal["erase"]


class SelectStep(_Related):
    tool: Literal["select"]
    keep: Literal["matching", "others"]


class JoinStep(_Related):
    tool: Literal["join"]
    take: Annotated[list[Take], Field(max_length=50)] = []
    stats: Annotated[list[Stat], Field(max_length=20)] = []


class DissolveStep(_Model):
    tool: Literal["dissolve"]
    by: Annotated[list[Name], Field(max_length=10)]
    stats: Annotated[list[Stat], Field(max_length=20)] = []


class SlopeStep(_Model):
    tool: Literal["slope"]
    unit: Literal["degree", "percent"]


Level = Annotated[float, Field(allow_inf_nan=False)]


class ContoursStep(_Model):
    tool: Literal["contours"]
    interval: Annotated[float, Field(gt=0, allow_inf_nan=False)] | None = None
    levels: Annotated[list[Level], Field(min_length=1, max_length=200)] | None = None
    as_: Literal["lines", "areas"] = Field(alias="as")


class RasterStat(_Model):
    op: Literal["mean", "min", "max", "sum"]
    as_: Name = Field(alias="as")


class ZonalStep(_Model):
    tool: Literal["zonal"]
    layer: Annotated[UUID, Field(strict=False)]
    measure: Literal["value", "slope_degree", "slope_percent"]
    stats: Annotated[list[RasterStat], Field(min_length=1, max_length=20)]


InputName = Annotated[str, Field(pattern=r"^[a-z][a-z0-9_]{0,62}$")]


class CustomStep(_Model):
    tool: Literal["custom"]
    name: Annotated[str, Field(pattern=r"^[a-z][a-z0-9-]{0,62}$")]
    inputs: Annotated[dict[InputName, Annotated[UUID, Field(strict=False)]], Field(max_length=9)]
    params: Annotated[dict[str, Any], Field(max_length=50)]


Step = Annotated[
    FilterStep
    | BufferStep
    | ClipStep
    | EraseStep
    | SelectStep
    | JoinStep
    | DissolveStep
    | SlopeStep
    | ContoursStep
    | ZonalStep
    | CustomStep,
    Field(discriminator="tool"),
]


class Recipe(_Model):
    version: Literal[1]
    source: Annotated[UUID, Field(strict=False)]
    steps: Annotated[list[Step], Field(max_length=10)]

    def layers(self) -> list[str]:
        """The layers it reads, each once: the source first."""
        others = (layer for step in self.steps for layer in step_layers(step))
        return list(dict.fromkeys([str(self.source), *others]))


def step_layers(step: Any) -> list[str]:
    """The layers that a step reads beside the result so far."""
    if isinstance(step, CustomStep):
        return [str(layer) for layer in step.inputs.values()]
    return [str(step.layer)] if isinstance(step, _Other | ZonalStep) else []


def read_recipe(value: Any) -> Recipe:
    """The recipe, when it has the shape of the schema."""
    try:
        recipe = Recipe.model_validate(value)
    except ValidationError as e:
        problem = e.errors(include_url=False, include_input=False)[0]
        where = ".".join(str(p) for p in problem["loc"]) or "the recipe"
        raise RecipeError(f"The recipe can't be read: {where}: {problem['msg']}.") from e
    if len(recipe.layers()) > MAX_LAYERS:
        raise RecipeError(f"A recipe can use at most {MAX_LAYERS} layers.")
    return recipe


# --- Layers and fields -------------------------------------------------------------------


@dataclass(frozen=True, slots=True)
class Source:
    """A layer that a recipe reads, as the catalogue and its table have it."""

    id: str
    schema: str
    table: str
    geometry_column: str
    geometry_type: str
    srid: int
    key: str
    attributes: Sequence[Mapping[str, Any]]
    """``name`` and ``type``: the layer's fields, its key among them."""
    numbered: bool = True
    """The key is a whole number and a primary key, so it can be the feature's number."""
    as_text: frozenset[str] = frozenset()
    """Fields of a type that somebody made in the database (an enum, a domain). The result
    has their text: a layer's table has PostgreSQL's own types only (D-223)."""


@dataclass(frozen=True, slots=True)
class RasterLayer:
    """A raster layer that a recipe reads: its original file, never the tiles made from it."""

    id: str
    storage_key: str
    filename: str
    size: int
    band: int = 1
    nodata: float | None = None
    """What the layer's settings say instead of the file."""
    categorical: bool = False


@dataclass(frozen=True, slots=True)
class Carried:
    """A field on its way through the steps."""

    name: str
    type: str
    column: str
    """In the working tables."""


FAMILY_DIMENSION = {"point": 1, "line": 2, "polygon": 3}
"""What ST_CollectionExtract takes for a family."""
_FAMILIES = {
    "point": "point",
    "linestring": "line",
    "curve": "line",
    "compoundcurve": "line",
    "polygon": "polygon",
    "surface": "polygon",
    "curvepolygon": "polygon",
}


def geometry_family(geometry_type: str) -> str:
    """As ``karta.style_family``."""
    base = re.sub(r"(ZM|Z|M)$", "", geometry_type)
    return _FAMILIES.get(re.sub(r"^Multi", "", base).lower(), "geometry")


def _fields(source: Source) -> list[tuple[str, str]]:
    """The fields it hands on: not one with the name of the made layer's geometry, as
    ``sourceShape`` in recipe.ts."""
    return [f for f in all_fields(source) if f[0] != GEOMETRY_COLUMN]


def _type_sql(pg_type: str) -> sql.Composable:
    """One of PostgreSQL's own types for a cast, as ``format_type`` writes it."""
    if not re.fullmatch(r"[a-z ]+(\(\d+(,-?\d+)?\))?[a-z ]*", pg_type):
        raise AssertionError(pg_type)  # pragma: no cover (an ordered type is one of these)
    return sql.SQL(pg_type)  # type: ignore[arg-type]


# --- The plan ----------------------------------------------------------------------------


@dataclass(frozen=True, slots=True)
class Stage:
    """What there is after the source or after a step."""

    family: str | None
    """None for a raster."""
    fields: tuple[Carried, ...]
    step: Any = None
    """The step that made it; None for the source."""
    source: Source | RasterLayer | None = None
    """The layer that is read for it."""
    uses: tuple[Carried, ...] = ()
    """Fields of the other layer that a join reads, by their columns in its working table."""
    made: tuple[tuple[str, sql.Composable], ...] = ()
    """The columns a step adds, each with its expression."""
    inputs: Mapping[str, Source | RasterLayer] = field(default_factory=dict)
    """The layers of a custom tool, by the input's name."""
    params: Mapping[str, Any] = field(default_factory=dict)
    """What a custom tool gets, its defaults among them."""
    new: Mapping[str, str] = field(default_factory=dict)
    """The fields a custom tool adds, name to its own word for the type."""

    @property
    def tool(self) -> str:
        return "source" if self.step is None else str(self.step.tool)


@dataclass(frozen=True, slots=True)
class Plan:
    recipe: Recipe
    stages: tuple[Stage, ...]
    """The source, then one for each step."""

    @property
    def family(self) -> str:
        return self.stages[-1].family  # type: ignore[return-value] (plan ends in shapes)


class _ToolChanged(FieldError):
    """The step was right for the tool as it was."""


def plan(
    recipe: Recipe,
    sources: Mapping[str, Source | RasterLayer],
    manifests: Mapping[str, dict[str, Any]] | None = None,
) -> Plan:
    """The recipe checked against its layers. ``sources`` has every one of them, by id;
    ``manifests`` those of the custom tools it uses, by name."""
    source = sources[str(recipe.source)]
    columns = (f"c{n}" for n in count(1))
    if isinstance(source, RasterLayer):
        stage = Stage(None, (), source=source)
    else:
        fields = tuple(Carried(n, t, next(columns)) for n, t in _fields(source))
        stage = Stage(geometry_family(source.geometry_type), fields, source=source)
    stages = [stage]
    for number, step in enumerate(recipe.steps, 1):
        try:
            if isinstance(step, SlopeStep | ContoursStep):
                stage = _raster_stage(stage, step, columns)
            elif stage.family is None:
                raise FieldError(NEEDS_SHAPES)
            elif isinstance(step, ZonalStep):
                stage = _zonal_stage(stage, step, sources[str(step.layer)], columns)
            elif isinstance(step, CustomStep):
                inputs = {name: sources[str(i)] for name, i in step.inputs.items()}
                stage = _custom_stage(stage, step, inputs, (manifests or {})[step.name], columns)
            else:
                other = sources[str(step.layer)] if isinstance(step, _Other) else None
                if isinstance(other, RasterLayer):
                    raise FieldError(SHAPE_LAYER)
                stage = _next_stage(stage, step, other, columns)
        except RuleError as e:
            # Its message names a field, and the job is read by people who may not open the
            # layer that has it. The check in the panel says which one.
            log.warning("recipe step %d (%s): %s", number, step.tool, e)
            raise RecipeError(RULE_MISFIT, step=number, tool=step.tool) from e
        except FieldError as e:
            stopped = "tool_changed" if isinstance(e, _ToolChanged) else None
            raise RecipeError(str(e), step=number, tool=step.tool, stopped=stopped) from e
        stages.append(stage)
    if stage.family is None:
        last = {"step": len(recipe.steps), "tool": stage.tool} if recipe.steps else {}
        raise RecipeError(ENDS_IN_RASTER, **last)
    return Plan(recipe, tuple(stages))


def _raster_stage(before: Stage, step: SlopeStep | ContoursStep, columns: Any) -> Stage:
    if before.family is not None:
        raise FieldError(NEEDS_RASTER)
    if before.step is None and before.source.categorical:
        raise FieldError(CLASSES)
    if isinstance(step, SlopeStep):
        if before.step is not None:
            raise FieldError("The steepness was worked out already.")
        return Stage(None, (), step)
    if (step.interval is None) == (step.levels is None):
        raise FieldError("Give either the distance between two levels, or the levels.")
    if step.levels is not None and any(a >= b for a, b in pairwise(step.levels)):
        raise FieldError("Each level must be larger than the one before.")
    names = ("level",) if step.as_ == "lines" else ("level_min", "level_max")
    fields = tuple(Carried(n, "double precision", next(columns)) for n in names)
    return Stage("line" if step.as_ == "lines" else "polygon", fields, step)


def _zonal_stage(
    before: Stage, step: ZonalStep, other: Source | RasterLayer, columns: Any
) -> Stage:
    if before.family != "polygon":
        raise FieldError("This step needs areas, not points, lines or shapes of several kinds.")
    if not isinstance(other, RasterLayer):
        raise FieldError("Choose a raster layer for this step.")
    if other.categorical:
        raise FieldError(CLASSES)
    new: list[Carried] = []
    for stat in step.stats:
        _check_new(stat.as_, [f.name for f in (*before.fields, *new)])
        new.append(Carried(stat.as_, "double precision", next(columns)))
    return Stage(before.family, (*before.fields, *new), step, other)


# --- Custom tools ---

TOOL_TYPES = {
    "text": "text",
    "integer": "bigint",
    "number": "double precision",
    "boolean": "boolean",
    "date": "date",
    "timestamp": "timestamp with time zone",
}
"""A tool's word for a type (tool_manifest.schema.json) -> the type of the field it makes."""
_WHOLE = frozenset({"smallint", "integer", "bigint"})


def tool_type(pg_type: str) -> str | None:
    """A tool's word for the type of a field. None for one that it gets as text, but which
    fits no setting that asks for a type: a uuid, JSON, a list."""
    kind = attribute_kind(pg_type)
    if kind == "number":
        return "integer" if pg_type in _WHOLE else "number"
    return {"timestamptz": "timestamp"}.get(kind, kind) if kind not in ("uuid", "other") else None


def _custom_stage(
    before: Stage,
    step: CustomStep,
    layers: Mapping[str, Source | RasterLayer],
    manifest: Mapping[str, Any],
    columns: Any,
) -> Stage:
    declared = {str(i["name"]): i for i in manifest["inputs"]}
    first, *_ = declared
    if first in layers or any(name not in declared for name in layers):
        raise _ToolChanged("The tool has no such input any more. Open the recipe to see why.")
    for name, wanted in declared.items():
        if name != first and name not in layers:
            if wanted.get("required", True):
                raise _ToolChanged("The tool needs a layer that isn't chosen here.")
            continue
        layer = layers.get(name)
        if isinstance(layer, RasterLayer) != (wanted["kind"] == "raster"):
            raise _ToolChanged("The tool needs another kind of layer here.")
        if "geometry" in wanted:
            family = before.family if layer is None else geometry_family(layer.geometry_type)
            if family != wanted["geometry"]:
                words = {"point": "points", "line": "lines", "polygon": "areas"}
                raise _ToolChanged(f"The tool needs {words[wanted['geometry']]} here.")
    given = [[f.name for f in before.fields]]
    given += [[n for n, _ in all_fields(o)] for o in layers.values() if isinstance(o, Source)]
    for names in given:
        if len({name.casefold() for name in names}) < len(names):
            # Not which: whoever reads the job may not see the layer.
            raise FieldError(
                "Two fields here have the same name but for capitals. A tool can't tell them apart."
            )
    try:
        params = check_params(dict(manifest), step.params)
    except ToolError as e:
        raise (_ToolChanged if e.stopped == "tool_changed" else FieldError)(str(e)) from e

    for name, schema in manifest["params"]["properties"].items():
        wanted = (schema.get("items") or schema).get("x-karta-field")
        if wanted is None or name not in params:
            continue
        source = wanted["input"]
        if source != first and source not in layers:
            if name in step.params:
                raise _ToolChanged("A setting names a field of a layer that isn't chosen here.")
            del params[name]  # the default for a layer that isn't there
            continue
        fields = {f.name: f.type for f in before.fields}
        if source != first:
            fields = dict(all_fields(layers[source]))
        for value in params[name] if schema["type"] == "array" else [params[name]]:
            if value not in fields:
                raise FieldError(LACKS if source == first else OTHER_LACKS)
            kind = tool_type(fields[value])
            types = wanted.get("types")
            if types and kind not in types and not (kind == "integer" and "number" in types):
                raise FieldError("A field that the tool uses has the wrong type for it.")

    output = manifest["output"]
    keeps = output.get("keepsFieldsOf")
    kept: tuple[Carried, ...] = ()
    if keeps == first:
        kept = before.fields
    elif keeps in layers:
        kept = tuple(Carried(n, t, next(columns)) for n, t in _fields(layers[keeps]))
    made: list[Carried] = []
    for item in output["fields"]:
        _check_new(item["name"], [f.name for f in (*kept, *made)])
        made.append(Carried(item["name"], TOOL_TYPES[item["type"]], next(columns)))
    return Stage(
        output["geometry"],
        (*kept, *made),
        step,
        inputs=layers,
        params=params,
        new={item["name"]: item["type"] for item in output["fields"]},
    )


def _next_stage(before: Stage, step: Any, other: Source | None, columns: Any) -> Stage:
    """Raises :class:`FieldError` or :class:`RuleError` when the step doesn't fit."""
    if isinstance(step, _Other) and step.where is not None:
        _where(step, other)
    if isinstance(step, _Related) and (step.relation == "near") != (step.distance is not None):
        raise FieldError("Near needs a distance, and nothing else takes one.")
    fields = before.fields
    match step:
        case FilterStep():
            compile_rule(step.where, _rule_layer(before))
        case BufferStep():
            return Stage("polygon", fields, step)
        case ClipStep() | EraseStep():
            if geometry_family(other.geometry_type) in ("point", "line"):
                raise FieldError("The other layer must have areas, not points or lines.")
        case JoinStep():
            if not (step.take or step.stats):
                raise FieldError("Add at least one field.")
            uses = [Carried(n, t, f"o{i}") for i, (n, t) in enumerate(all_fields(other), 1)]
            by_name = {f.name: f for f in uses}
            taken = [f.name for f in fields]
            made: list[tuple[str, sql.Composable]] = []
            new: list[Carried] = []
            read: dict[str, Carried] = {}

            def add(name: str, pg_type: str, expression: sql.Composable) -> None:
                _check_new(name, taken)
                taken.append(name)
                new.append(Carried(name, pg_type, next(columns)))
                made.append((new[-1].column, expression))

            for item in step.take:
                field = _named(item.field, by_name, OTHER_LACKS)
                read[field.name] = field
                add(item.as_, field.type, _col("b", field.column))
            for stat in step.stats:
                expression, pg_type = _stat(stat, by_name, OTHER_LACKS, "o")
                if stat.field is not None:
                    read[stat.field] = by_name[stat.field]
                add(stat.as_, pg_type, expression)
            return Stage(
                before.family, (*fields, *new), step, other, tuple(read.values()), tuple(made)
            )
        case DissolveStep():
            by_name = {f.name: f for f in fields}
            kept = []
            for name in step.by:
                field = _named(name, by_name, LACKS)
                if attribute_kind(field.type) == "other":
                    raise FieldError("Features can't be merged by the values of this field.")
                if field in kept:
                    raise FieldError("A field to merge by is there twice.")
                kept.append(field)
            taken = [f.name for f in kept]
            made, new = [], []
            for stat in step.stats:
                expression, pg_type = _stat(stat, by_name, LACKS, "f")
                _check_new(stat.as_, taken)
                taken.append(stat.as_)
                new.append(Carried(stat.as_, pg_type, next(columns)))
                made.append((new[-1].column, expression))
            return Stage(before.family, (*kept, *new), step, made=tuple(made))
    return replace(before, step=step, source=other, uses=(), made=())


def all_fields(source: Source) -> list[tuple[str, str]]:
    """(name, type in a result) of what a recipe may name. ``karta_fid`` is Karta's own
    number, never a field; a registered table's key is one."""
    return [
        (str(a["name"]), "text" if a["name"] in source.as_text else str(a["type"]))
        for a in source.attributes
        if a["name"] != FID_COLUMN
    ]


def _named(name: str, fields: Mapping[str, Carried], lacks: str) -> Carried:
    if name not in fields:
        raise FieldError(lacks)
    return fields[name]


def _check_new(name: str, taken: Iterable[str]) -> None:
    check_name(name)
    if name != name.strip():
        raise FieldError("A field's name can't start or end with a space.")
    check_name(name.lower())  # the reserved ones in any letters
    if name_taken(name, [FID_COLUMN, GEOMETRY_COLUMN]):
        raise FieldError(f'"{name}" is a reserved name. Choose another.')
    if name_taken(name, taken):
        raise FieldError("A new field has the name of one that is already there.")


_ORDERED = ("number", "text", "date", "timestamp", "timestamptz")


def _stat(
    stat: Stat, fields: Mapping[str, Carried], lacks: str, alias: str
) -> tuple[sql.Composable, str]:
    """The aggregate and the type of its field."""
    if stat.op == "count":
        if stat.field is not None:
            raise FieldError("Counting takes no field.")
        return sql.SQL("count(*)"), "bigint"
    if stat.field is None:
        raise FieldError(f"Choose the field for {stat.op}.")
    field = _named(stat.field, fields, lacks)
    kind, column = attribute_kind(field.type), _col(alias, field.column)
    if stat.op in ("sum", "avg"):
        if kind != "number":
            raise FieldError(f"The field for {stat.op} is not a number.")
        # Through numeric: a sum of floating-point numbers depends on their order.
        function = sql.SQL(stat.op)
        return (
            sql.SQL("{}({}::numeric)::double precision").format(function, column),
            "double precision",
        )
    if kind not in _ORDERED:
        raise FieldError(f"The field for {stat.op} has no smallest or largest value.")
    function = sql.SQL(stat.op)
    if kind == "text":
        column = sql.SQL("{}::text").format(column)
    # Cast back: an aggregate loses the length of numeric(10,2).
    return (
        sql.SQL("{}({})::{}").format(function, column, _type_sql(field.type)),
        field.type,
    )


def _rule_layer(stage: Stage) -> RuleLayer:
    return RuleLayer(
        [{"name": f.name, "type": f.type} for f in stage.fields], GEOMETRY_COLUMN, 4326
    )


def _where(step: Any, other: Source) -> sql.Composable:
    """The rule on the other layer's own table."""
    fields = [a for a in other.attributes if a["name"] != FID_COLUMN]
    return compile_rule(step.where, RuleLayer(fields, other.geometry_column, other.srid))


# --- SQL -----------------------------------------------------------------------------------


def _col(alias: str, column: str) -> sql.Composable:
    return sql.SQL("{}.{}").format(sql.SQL(alias), sql.Identifier(column))


def _list(parts: Iterable[sql.Composable]) -> sql.Composable:
    return sql.SQL(", ").join(parts)


def _carry(alias: str, fields: Iterable[Carried]) -> sql.Composable:
    """``, f.c1, f.c2``: what a step hands on."""
    return sql.Composed([sql.SQL(", ") + _col(alias, f.column) for f in fields])


def _number(value: float) -> sql.Composable:
    return sql.SQL("({})::double precision").format(sql.Literal(value))


def read_sql(stage: Stage, limit: int) -> sql.Composable:
    """A layer's features as a working table has them, and ``repaired``.

    For the source stage all fields, for a step the ones it reads of its other layer.
    Rows without a geometry are left out, invalid shapes repaired after they are in WGS84.
    """
    source = stage.source
    fields = stage.uses if isinstance(stage.step, _Other) else stage.fields
    geom = _col("t", source.geometry_column)
    if re.search("curve|surface|geometry", source.geometry_type, re.I):
        geom = sql.SQL("ST_CurveToLine({})").format(geom)
    if source.srid != 4326:
        geom = sql.SQL("ST_Transform({}, 4326)").format(geom)
    key = _col("t", source.key)
    number = "{}::bigint" if source.numbered else "row_number() OVER (ORDER BY {})"
    columns = [
        sql.SQL("{}{} AS {}").format(
            _col("t", f.name),
            sql.SQL("::text" if f.name in source.as_text else ""),
            sql.Identifier(f.column),
        )
        for f in fields
    ]
    conditions = [sql.SQL("NOT ST_IsEmpty(g.geom)")]
    if isinstance(stage.step, _Other) and stage.step.where is not None:
        conditions.append(_where(stage.step, source))
    return _read(
        fid=sql.SQL(number).format(key),
        columns=columns,
        table=sql.Identifier(source.schema, source.table),
        geom=geom,
        family=geometry_family(source.geometry_type),
        conditions=conditions,
        limit=limit,
    )


def _read(
    *,
    fid: sql.Composable,
    columns: Iterable[sql.Composable],
    table: sql.Identifier,
    geom: sql.Composable,
    family: str,
    conditions: Iterable[sql.Composable],
    limit: int,
) -> sql.Composable:
    # "structure" keeps an area whose parts overlap; the default would make holes of them.
    repaired = sql.SQL("ST_MakeValid(r.geom, 'method=structure keepcollapsed=false')")
    dimension = FAMILY_DIMENSION.get(family)
    if dimension is not None:
        repaired = sql.SQL("ST_CollectionExtract({}, {})").format(repaired, sql.Literal(dimension))
    # OFFSET 0 keeps the planner from computing a shape again wherever it is used.
    return sql.SQL(
        "SELECT {fid} AS fid, g.geom, NOT v.valid AS repaired{columns} FROM {table} t "
        "CROSS JOIN LATERAL (SELECT ST_Force2D({geom}) AS geom OFFSET 0) r "
        "CROSS JOIN LATERAL (SELECT ST_IsValid(r.geom) AS valid OFFSET 0) v "
        "CROSS JOIN LATERAL (SELECT CASE WHEN v.valid THEN r.geom ELSE {repaired} END AS geom "
        "OFFSET 0) g WHERE {where} LIMIT {limit}"
    ).format(
        fid=fid,
        columns=sql.Composed([sql.SQL(", ") + c for c in columns]),
        table=table,
        geom=geom,
        repaired=repaired,
        where=sql.SQL(" AND ").join(conditions),
        limit=sql.Literal(limit),
    )


# --- Between a table and a file ---


BAND = "band"
"""The field with the number of an area's band: 1 below the first level, 2 from there on."""


def loaded_sql(
    stage: Stage, table: sql.Identifier, limit: int, levels: Sequence[float] | None = None
) -> sql.Composable:
    """What ``contours`` or a custom tool made, from the table its file was loaded into: there
    the fields have the names of their columns here already. ``levels``: for contours as
    areas, whose file has the number of the band only."""
    values = {f.column: _loaded(f, f.name not in stage.new) for f in stage.fields}
    if levels is not None:
        # Outside an array there is null: no limit.
        limits = sql.SQL("(ARRAY[{}]::double precision[])").format(_list(map(_number, levels)))
        low, high = (f.column for f in stage.fields)
        band = _col("t", BAND)
        values = {
            low: sql.SQL("{}[{}::integer - 1]").format(limits, band),
            high: sql.SQL("{}[{}::integer]").format(limits, band),
        }
    return _read(
        fid=_col("t", FID_COLUMN),
        columns=[sql.SQL("{} AS {}").format(v, sql.Identifier(c)) for c, v in values.items()],
        table=table,
        geom=sql.SQL("ST_CurveToLine(t.geom)"),
        family=str(stage.family),
        conditions=[sql.SQL("NOT ST_IsEmpty(g.geom)")],
        limit=limit,
    )


# As format_type writes a type: maybe a schema, a name, a length, and [] for a list.
_ANY_TYPE = re.compile(
    r'((?:[a-z_][a-z0-9_]*|"[^"]+")\.)?([a-z_][a-z0-9_ ]*|"[^"]+")(\(\d+(,-?\d+)?\))?[a-z ]*(\[\])?'
)


def _loaded(field: Carried, kept: bool) -> sql.Composable:
    """A field out of a file, in the type it has in the recipe."""
    column = _col("t", field.column)
    if not kept:
        return sql.SQL("{}::{}").format(column, _type_sql(field.type))
    if not _ANY_TYPE.fullmatch(field.type):
        raise RecipeError("A tool can't hand on a field of this type.")  # pragma: no cover
    if attribute_kind(field.type) == "timestamp":
        column = sql.SQL("({} AT TIME ZONE 'UTC')").format(column)
    return sql.SQL("{}::{}").format(column, sql.SQL(field.type))  # type: ignore[arg-type]


def file_fields(stage: Stage) -> dict[str, str]:
    """The fields that the file of a stage must have, name to a tool's word for the type."""
    if isinstance(stage.step, ContoursStep):
        areas = stage.step.as_ == "areas"
        return {BAND: "number"} if areas else {f.name: "number" for f in stage.fields}
    return {f.name: stage.new.get(f.name) or tool_type(f.type) or "text" for f in stage.fields}


def file_sql(
    table: sql.Identifier, fields: Sequence[Carried], names: Sequence[str]
) -> sql.Composable:
    """A working table for a tool: its fields by their own names, in types a file can hold.
    ``names`` are those of the number and the shape."""
    taken: list[str] = list(names)
    columns: list[sql.Composable] = []
    for item in fields:
        if name_taken(item.name, taken):
            raise RecipeError(
                "A layer has a field with a name that Karta uses itself. A tool can't read that."
            )
        taken.append(item.name)
        kind, column = tool_type(item.type), _col("f", item.column)
        if attribute_kind(item.type) == "timestamp":
            column = sql.SQL("({} AT TIME ZONE 'UTC')").format(column)
        columns.append(
            sql.SQL(", {}::{} AS {}").format(
                column,
                sql.SQL(TOOL_TYPES[kind or "text"]),  # type: ignore[arg-type]
                sql.Identifier(item.name),
            )
        )
    return sql.SQL("SELECT f.fid AS {}, f.geom AS {}{} FROM {} f ORDER BY f.fid").format(
        *(sql.Identifier(name) for name in names), sql.Composed(columns), table
    )


def wrong_shapes_sql(stage: Stage, table: sql.Identifier) -> sql.Composable:
    """Whether a loaded table has a shape of another family, or one off the map."""
    family = {"point": "POINT", "line": "LINESTRING", "polygon": "POLYGON"}[str(stage.family)]
    return sql.SQL(
        "SELECT coalesce(bool_or(GeometryType(ST_CurveToLine(t.geom)) NOT IN ({one}, {many})), "
        "false) AS family, coalesce(bool_or(NOT ST_Force2D(t.geom) @ "
        "ST_MakeEnvelope(-181, -90.001, 181, 90.001, 4326)), false) AS place "
        "FROM {table} t WHERE NOT ST_IsEmpty(t.geom)"
    ).format(one=sql.Literal(family), many=sql.Literal(f"MULTI{family}"), table=table)


ZONE_STEP = 0.05
"""Degrees. As for buffers: a longer edge is straight on the map, not in the raster's system."""


def zones_sql(
    table: sql.Identifier,
    boxes: Sequence[Sequence[float]],
    without: sql.Identifier | None = None,
) -> sql.Composable:
    """The areas near a raster, cut at ``boxes``: far from it, its coordinate system may not
    work. ``without``: only the areas that this table of numbers has none for."""
    return sql.SQL(
        "SELECT z.fid AS zone, z.geom FROM (SELECT f.fid, ST_CollectionExtract(ST_Collect("
        "ST_ClipByBox2D(ST_Segmentize(f.geom, {}), b.geom)), 3) AS geom FROM {} f "
        "JOIN (VALUES {}) b (geom) ON f.geom && b.geom{} GROUP BY f.fid) z "
        "WHERE NOT ST_IsEmpty(z.geom) ORDER BY z.fid"
    ).format(
        _number(ZONE_STEP),
        table,
        _list(
            sql.SQL("(ST_MakeEnvelope({}, 4326))").format(_list(map(_number, box))) for box in boxes
        ),
        sql.SQL("")
        if without is None
        else sql.SQL(" WHERE NOT EXISTS (SELECT 1 FROM {} s WHERE s.fid = f.fid)").format(without),
    )


def zonal_sql(before: Stage, stage: Stage, table: sql.Identifier, stats: sql.Identifier) -> Any:
    """Every area with its numbers; null where there are none."""
    new = [f for f in stage.fields if f not in before.fields]
    return sql.SQL("SELECT f.fid, f.geom{}{} FROM {} f LEFT JOIN {} s USING (fid)").format(
        _carry("f", before.fields),
        sql.Composed(
            [
                sql.SQL(", s.{} AS {}").format(
                    sql.Identifier(f"s_{stat.op}"), sql.Identifier(f.column)
                )
                for stat, f in zip(stage.step.stats, new, strict=True)
            ]
        ),
        table,
        stats,
    )


MASK_VERTICES = 128


def mask_sql(other: sql.Identifier) -> sql.Composable:
    """The other layer's areas in small pieces: a large one is slow to test and to cut with."""
    return sql.SQL(
        "SELECT ST_Subdivide(ST_CollectionExtract(o.geom, 3), {}) AS geom FROM {} o "
        "WHERE ST_Dimension(o.geom) = 2"
    ).format(sql.Literal(MASK_VERTICES), other)


NEAR_CORNERS = 128
"""A shape with more is slow to measure to as a whole."""
_NEAR_RUN = 64


def is_near(stage: Stage) -> bool:
    return isinstance(stage.step, _Related) and stage.step.relation == "near"


def large_sql(other: sql.Identifier) -> sql.Composable:
    return sql.SQL("SELECT EXISTS (SELECT 1 FROM {} WHERE ST_NPoints(geom) > {}) AS large").format(
        other, sql.Literal(NEAR_CORNERS)
    )


def near_sql(other: sql.Identifier, distance: float) -> sql.Composable:
    """The other layer's shapes in parts that are quick to measure to: ``part_of``, ``geom``
    and ``inside``.

    A line, or the border of an area, is taken apart at corners it has. A new corner, as
    ST_Subdivide makes them, would move the edge: on the spheroid the way between two corners
    is not the straight line on the map, and for an edge of one degree at 60 degrees north
    the two are 100 m apart. So every distance stays what it was.

    Of an area ``inside`` has the whole, for what lies in it and far from its border. That
    test is on the map, so it is right only where the two ways are nearer to one another than
    the distance; an area with an edge too long for that stays whole. The bound is twice
    L² tan(latitude) / 4R, what the two ways can be apart at most.
    """
    return sql.SQL(
        "WITH small AS (SELECT o.fid AS part_of, o.geom FROM {other} o "
        "WHERE ST_NPoints(o.geom) <= {corners}), "
        "d AS MATERIALIZED (SELECT row_number() OVER () AS id, o.fid AS part_of, d.geom, "
        "ST_NPoints(d.geom) > {corners} AS large FROM {other} o CROSS JOIN LATERAL "
        "ST_Dump(o.geom) d WHERE ST_NPoints(o.geom) > {corners}), "
        "l AS (SELECT d.id, d.part_of, 0 AS ring, d.geom FROM d "
        "WHERE d.large AND ST_Dimension(d.geom) = 1 "
        "UNION ALL SELECT d.id, d.part_of, r.path[1], ST_ExteriorRing(r.geom) FROM d "
        "CROSS JOIN LATERAL ST_DumpRings(d.geom) r WHERE d.large AND ST_Dimension(d.geom) = 2), "
        "p AS MATERIALIZED (SELECT l.id, l.part_of, l.ring, p.path[1] - 1 AS n, p.geom, "
        "lead(p.geom) OVER (PARTITION BY l.id, l.ring ORDER BY p.path[1]) AS next "
        "FROM l CROSS JOIN LATERAL ST_DumpPoints(l.geom) p), "
        "e AS (SELECT p.id, bool_and(abs(ST_X(p.geom) - ST_X(p.next)) < 10 AND "
        "ST_DistanceSphere(p.geom, p.next) ^ 2 * "
        "tan(radians(greatest(abs(ST_Y(p.geom)), abs(ST_Y(p.next))))) "
        "< 2 * 6356752 * {distance}) AS short FROM p WHERE p.next IS NOT NULL GROUP BY p.id), "
        "w AS (SELECT d.id, d.part_of, d.geom, d.large AND (ST_Dimension(d.geom) = 1 OR e.short) "
        "AS cut FROM d LEFT JOIN e USING (id)) "
        "SELECT part_of, geom, false AS inside FROM small "
        "UNION ALL SELECT part_of, geom, false FROM w WHERE NOT cut "
        "UNION ALL SELECT part_of, geom, true FROM w WHERE cut AND ST_Dimension(geom) = 2 "
        # A corner where two runs meet belongs to both.
        "UNION ALL SELECT p.part_of, ST_MakeLine(p.geom ORDER BY p.n), false "
        "FROM p JOIN w ON w.id = p.id AND w.cut CROSS JOIN LATERAL (SELECT p.n / {run} AS run "
        "UNION ALL SELECT p.n / {run} - 1 WHERE p.n % {run} = 0 AND p.n > 0) r "
        "GROUP BY p.id, p.part_of, p.ring, r.run HAVING count(*) > 1"
    ).format(
        other=other,
        corners=sql.Literal(NEAR_CORNERS),
        run=sql.Literal(_NEAR_RUN),
        distance=_number(distance),
    )


def _near_parts(before: Stage, step: Any, parts: sql.Identifier) -> list[sql.Composable]:
    """What finds the parts within the distance of ``f``: two queries on ``p``."""
    # A corner of f is the same on the map and on the spheroid; its edges are not.
    inner = sql.SQL("f.geom" if before.family == "point" else "ST_Points(f.geom)")
    return [
        sql.SQL("FROM {} p WHERE NOT p.inside AND {}").format(
            parts, _within_distance("p", step.distance)
        ),
        sql.SQL("FROM {} p WHERE p.inside AND ST_Intersects({}, p.geom)").format(parts, inner),
    ]


def step_sql(
    before: Stage,
    stage: Stage,
    table: sql.Identifier,
    other: sql.Identifier | None,
    parts: sql.Identifier | None = None,
) -> sql.Composable:
    """The statement of a step on ``table``, the result of the one before.

    ``other`` is the other layer's working table; for clip and erase that of its pieces.
    ``parts``, for near only: its shapes in parts (:func:`near_sql`), where that pays.
    """
    step = stage.step
    kept = _carry("f", before.fields)
    match step:
        case FilterStep():
            names = [
                sql.SQL("f.{} AS {}").format(sql.Identifier(f.column), sql.Identifier(f.name))
                for f in before.fields
            ]
            # The rule names the fields as people do, on the alias `t`.
            return sql.SQL(
                "SELECT f.fid, f.geom{kept} FROM {table} f WHERE EXISTS "
                "(SELECT 1 FROM (SELECT {names}) t WHERE {rule})"
            ).format(
                kept=kept,
                table=table,
                names=_list([sql.SQL("f.geom"), *names]),
                rule=compile_rule(step.where, _rule_layer(before)),
            )
        case BufferStep():
            return sql.SQL(
                "SELECT f.fid, x.geom{kept} FROM {table} f "
                "CROSS JOIN LATERAL (SELECT {shape} AS geom OFFSET 0) x "
                "WHERE NOT ST_IsEmpty(x.geom)"
            ).format(kept=kept, table=table, shape=_buffer(step.distance))
        case ClipStep() | EraseStep():
            return _cut_sql(before, table, other, erase=isinstance(step, EraseStep))
        case SelectStep():
            found = (
                [sql.SQL("FROM {} o WHERE {}").format(other, _relation(step))]
                if parts is None
                else _near_parts(before, step, parts)
            )
            return sql.SQL("SELECT f.fid, f.geom{kept} FROM {table} f WHERE {no}({found})").format(
                kept=kept,
                table=table,
                no=sql.SQL("NOT " if step.keep == "others" else ""),
                found=sql.SQL(" OR ").join(
                    [sql.SQL("EXISTS (SELECT 1 {})").format(part) for part in found]
                ),
            )
        case JoinStep():
            return _join_sql(before, stage, table, other, parts)
        case DissolveStep():
            return _dissolve_sql(before, stage, table)
    raise AssertionError(step)  # pragma: no cover


_RELATIONS = {
    "intersects": sql.SQL("ST_Intersects(f.geom, o.geom)"),
    "within": sql.SQL("ST_Within(f.geom, o.geom)"),
    "contains": sql.SQL("ST_Contains(f.geom, o.geom)"),
}


def _within_distance(alias: str, distance: float) -> sql.Composable:
    return sql.SQL("ST_DWithin(f.geom::geography, {}::geography, {})").format(
        _col(alias, "geom"), _number(distance)
    )


def _relation(step: Any) -> sql.Composable:
    if step.relation == "near":
        return _within_distance("o", step.distance)
    return _RELATIONS[step.relation]


def _same_family(family: str, shape: sql.Composable) -> sql.Composable:
    """What is left of a cut feature, without the points and lines of a mere touch."""
    if family in FAMILY_DIMENSION:
        return sql.SQL("ST_CollectionExtract({}, {})").format(
            shape, sql.Literal(FAMILY_DIMENSION[family])
        )
    return sql.SQL(
        "CASE WHEN GeometryType(f.geom) = 'GEOMETRYCOLLECTION' THEN {} "
        "ELSE ST_CollectionExtract({}, ST_Dimension(f.geom) + 1) END"
    ).format(shape, shape)


def _cut_sql(
    before: Stage, table: sql.Identifier, pieces: sql.Identifier, *, erase: bool
) -> sql.Composable:
    # Only the pieces that a feature meets are joined, for that feature: never the whole
    # mask. A feature inside one piece, the usual case, needs no cutting.
    mask = sql.SQL("CASE cardinality(m.geoms) WHEN 1 THEN m.geoms[1] ELSE ST_Union(m.geoms) END")
    if erase:
        shape = sql.SQL(
            "CASE WHEN m.geoms IS NULL THEN f.geom WHEN m.covered THEN NULL ELSE {} END"
        ).format(
            _same_family(before.family, sql.SQL("ST_Difference(f.geom, {})").format(mask)),
        )
    else:
        shape = sql.SQL(
            "CASE WHEN m.geoms IS NULL THEN NULL WHEN m.covered THEN f.geom ELSE {} END"
        ).format(
            _same_family(before.family, sql.SQL("ST_Intersection(f.geom, {})").format(mask)),
        )
    return sql.SQL(
        "SELECT f.fid, x.geom{kept} FROM {table} f "
        "CROSS JOIN LATERAL (SELECT array_agg(p.geom ORDER BY p.geom) AS geoms, "
        "bool_or(ST_Covers(p.geom, f.geom)) AS covered FROM {pieces} p "
        "WHERE ST_Intersects(f.geom, p.geom) OFFSET 0) m "
        "CROSS JOIN LATERAL (SELECT {shape} AS geom OFFSET 0) x "
        "WHERE x.geom IS NOT NULL AND NOT ST_IsEmpty(x.geom)"
    ).format(kept=_carry("f", before.fields), table=table, pieces=pieces, shape=shape)


def _join_sql(
    before: Stage,
    stage: Stage,
    table: sql.Identifier,
    other: sql.Identifier,
    parts: sql.Identifier | None,
) -> sql.Composable:
    step = stage.step
    taken = stage.made[: len(step.take)]
    stats = stage.made[len(step.take) :]
    query = [
        sql.SQL("SELECT f.fid, f.geom{}").format(_carry("f", before.fields)),
        sql.Composed([sql.SQL(", {} AS {}").format(e, sql.Identifier(c)) for c, e in taken]),
        sql.Composed([sql.SQL(", s.{}").format(sql.Identifier(c)) for c, _ in stats]),
        sql.SQL(" FROM {} f").format(table),
    ]
    if parts is None:
        matches = sql.SQL("{} o WHERE {}").format(other, _relation(step))
    else:
        # However many parts of a shape are near, UNION gives it once.
        matches = sql.SQL("({}) m JOIN {} o ON o.fid = m.part_of").format(
            sql.SQL(" UNION ").join(
                [sql.SQL("SELECT p.part_of {}").format(p) for p in _near_parts(before, step, parts)]
            ),
            other,
        )
    if taken:
        distance = (
            sql.SQL("round(ST_Distance(f.geom::geography, o.geom::geography)::numeric, 3)")
            if step.relation == "near"
            else sql.SQL("NULL::numeric")  # each of the others touches the feature
        )
        # Rounded to a square centimetre and a millimetre: beyond that a difference is
        # the arithmetic's, and the lower feature id decides. Worked out only for a choice.
        query.append(
            sql.SQL(
                " LEFT JOIN LATERAL (SELECT o.* FROM (SELECT o.*, count(*) OVER () AS n "
                "FROM {matches}) o ORDER BY "
                "CASE WHEN o.n > 1 AND ST_Dimension(f.geom) = 2 AND ST_Dimension(o.geom) = 2 "
                "THEN round(ST_Area(ST_Intersection(f.geom, o.geom)::geography)::numeric, 4) END "
                "DESC NULLS LAST, CASE WHEN o.n > 1 THEN {distance} END, o.fid LIMIT 1) b ON true"
            ).format(matches=matches, distance=distance)
        )
    if stats:
        query.append(
            sql.SQL(" LEFT JOIN LATERAL (SELECT {} FROM {}) s ON true").format(
                _list(sql.SQL("{} AS {}").format(e, sql.Identifier(c)) for c, e in stats),
                matches,
            )
        )
    return sql.Composed(query)


UNION_CHUNK = 500


def _dissolve_sql(before: Stage, stage: Stage, table: sql.Identifier) -> sql.Composable:
    """Neighbours are merged first, then the merged: one union of everything holds every
    shape in memory at once."""
    by = [f for f in stage.fields if f in before.fields]
    groups = _list(_col("f", f.column) for f in by)
    partition = sql.SQL("PARTITION BY {} ").format(groups) if by else sql.SQL("")
    order = sql.SQL("ORDER BY {}").format(groups) if by else sql.SQL("")
    merged = sql.SQL("ST_Union(c.geom ORDER BY c.chunk)")
    if before.family == "line":
        merged = sql.SQL("ST_LineMerge({})").format(merged)
    return sql.SQL(
        "WITH f AS MATERIALIZED (SELECT f.*, dense_rank() OVER ({order}) AS grp, "
        "(row_number() OVER ({partition}ORDER BY f.geom, f.fid) - 1) / {chunk} AS chunk "
        "FROM {table} f), "
        "c AS (SELECT grp, chunk, ST_Union(geom ORDER BY geom, fid) AS geom FROM f "
        "GROUP BY grp, chunk), "
        "g AS (SELECT c.grp, {merged} AS geom FROM c GROUP BY c.grp), "
        "s AS (SELECT f.grp, min(f.fid) AS fid{by}{stats} FROM f GROUP BY f.grp{by}) "
        "SELECT s.fid, g.geom{kept}{made} FROM s JOIN g USING (grp) WHERE NOT ST_IsEmpty(g.geom)"
    ).format(
        order=order,
        partition=partition,
        chunk=sql.Literal(UNION_CHUNK),
        table=table,
        merged=merged,
        by=_carry("f", by),
        stats=sql.Composed(
            [sql.SQL(", {} AS {}").format(e, sql.Identifier(c)) for c, e in stage.made]
        ),
        kept=_carry("s", by),
        made=sql.Composed([sql.SQL(", s.{}").format(sql.Identifier(c)) for c, _ in stage.made]),
    )


def result_sql(stage: Stage, table: sql.Identifier, geometry_type: str) -> sql.Composable:
    """The result with its own names. ``geometry_type`` is one of ours, never a layer's."""
    multi = geometry_type.startswith("Multi")
    return sql.SQL(
        "SELECT f.fid AS {key}{fields}, {shape}::geometry({type}, 4326) AS {geom} "
        "FROM {table} f ORDER BY f.fid"
    ).format(
        key=sql.Identifier(FID_COLUMN),
        fields=sql.Composed(
            [
                sql.SQL(", f.{} AS {}").format(sql.Identifier(f.column), sql.Identifier(f.name))
                for f in stage.fields
            ]
        ),
        shape=sql.SQL("ST_Multi(f.geom)" if multi else "f.geom"),
        type=sql.SQL(geometry_type),
        geom=sql.Identifier(GEOMETRY_COLUMN),
        table=table,
    )


# --- Buffers -------------------------------------------------------------------------------

# PostGIS's own ST_Buffer(geography) is not used: it works in one flat projection for the
# whole feature, World Mercator for a wide one, where a distance at 60 degrees north comes
# out half as long.
QUARTER = 8
"""Corners in a quarter of a circle, as ST_Buffer's default."""
WIDE = 1.5
"""Degrees. A wider or taller feature is buffered in pieces, each in its own projection."""
UTM_DISTANCE = 50_000
"""Metres. Up to here the zone's own projection is right to a few parts in 10,000."""
STEP_DEGREES = 0.05
"""A longer edge gets corners in between: it is straight on the map, not in a projection."""


def _buffer(distance: float) -> sql.Composable:
    """The area within ``distance`` metres of ``f.geom``, on the spheroid."""
    metres = _number(distance)
    reach = distance / 110_000  # in degrees of latitude, a little too much
    edge = sql.SQL(
        "(ST_YMax({g}) + {r} >= 90 OR ST_YMin({g}) - {r} <= -90 OR "
        "greatest(ST_XMax({g}), -ST_XMin({g})) + {r} / cos(radians(least(89.9, "
        "greatest(ST_YMax({g}), -ST_YMin({g})) + {r}))) >= 180)"
    )

    def near_edge(g: str) -> sql.Composable:
        return edge.format(g=sql.SQL(g), r=_number(reach))

    # A point: the ends of geodesics in every direction.
    circle = sql.SQL(
        "(SELECT ST_MakePolygon(ST_MakeLine(ST_Project(f.geom::geography, {d}, "
        "radians((a % {n}) * 360.0 / {n}))::geometry ORDER BY a)) "
        "FROM generate_series(0, {n}) AS a)"
    ).format(d=metres, n=sql.Literal(4 * QUARTER))

    def local(g: str) -> sql.Composable:
        """Buffered in a projection around the shape, and back."""
        # The projection cuts nothing at 180 degrees or at a pole, but longitudes jump
        # there: a line half a metre wide is taken out along the 180th meridian, so that
        # each part lies on one side.
        return sql.SQL(
            """(SELECT ST_MakeValid(CASE WHEN p.flat THEN ST_Transform(e.geom, 4326)
                ELSE ST_Transform(e.geom, p.proj, 4326) END, 'method=structure')
            FROM (SELECT c.*, {d} <= {utm} AND NOT c.edge AS flat,
                CASE WHEN c.y < 0 THEN 32700 ELSE 32600 END + c.zone AS srid,
                '+proj=aeqd +lat_0=' || c.y || ' +lon_0=' || c.x
                  || ' +datum=WGS84 +units=m +no_defs' AS proj,
                0.9996 / sqrt(1 - (cos(radians(c.y)) * sin(radians(c.x - (c.zone * 6 - 183)))) ^ 2)
                  AS scale
              FROM (SELECT c.*, least(60, greatest(1, floor((c.x + 180) / 6)::int + 1)) AS zone
                FROM (SELECT (ST_XMin({g}) + ST_XMax({g})) / 2 AS x,
                    (ST_YMin({g}) + ST_YMax({g})) / 2 AS y, {edge} AS edge OFFSET 0) c) c
              OFFSET 0) p
            CROSS JOIN LATERAL (SELECT ST_Segmentize({g}, {step}) AS geom OFFSET 0) s
            CROSS JOIN LATERAL (SELECT CASE WHEN p.flat
                THEN ST_Buffer(ST_Transform(s.geom, p.srid), {d} * p.scale, {quarter})
                ELSE ST_Buffer(ST_Transform(s.geom, p.proj), {d}, {quarter}) END AS geom
              OFFSET 0) b
            CROSS JOIN LATERAL (SELECT ST_Segmentize(CASE WHEN p.edge THEN ST_Difference(b.geom,
                ST_Buffer(ST_Transform(ST_Segmentize(ST_SetSRID(ST_MakeLine(
                  ST_Point(180, greatest(-90, ST_YMin({g}) - {r} - 1)),
                  ST_Point(180, least(90, ST_YMax({g}) + {r} + 1))), 4326), {step}), p.proj), 0.25))
                ELSE b.geom END, {length}) AS geom OFFSET 0) e)"""
        ).format(
            g=sql.SQL(g),
            d=metres,
            utm=_number(UTM_DISTANCE),
            edge=near_edge(g),
            step=_number(STEP_DEGREES),
            r=_number(reach),
            quarter=sql.Literal(QUARTER),
            length=_number(max(2000.0, distance / 10)),
        )

    # A wide shape: its own area and the buffers of the pieces of its outline.
    pieces = sql.SQL(
        """(SELECT ST_Union(u.geom ORDER BY u.geom) FROM (
            SELECT {local} AS geom
            FROM ST_Dump(f.geom) d
            CROSS JOIN LATERAL ST_Dump(CASE ST_Dimension(d.geom) WHEN 2 THEN ST_Boundary(d.geom)
              ELSE d.geom END) l
            CROSS JOIN LATERAL ST_Subdivide(ST_Segmentize(l.geom, {step}), 64) AS w(geom)
            CROSS JOIN LATERAL ST_Dump(w.geom) q
            UNION ALL
            SELECT ST_CollectionExtract(f.geom, 3) WHERE ST_Dimension(f.geom) = 2) u)"""
    ).format(local=local("q.geom"), step=_number(STEP_DEGREES))
    return sql.SQL(
        "CASE WHEN GeometryType(f.geom) = 'POINT' AND NOT {edge} THEN {circle} "
        "WHEN greatest(ST_XMax(f.geom) - ST_XMin(f.geom), ST_YMax(f.geom) - ST_YMin(f.geom)) "
        "<= {wide} THEN {local} ELSE {pieces} END"
    ).format(
        edge=near_edge("f.geom"),
        circle=circle,
        wide=_number(WIDE),
        local=local("f.geom"),
        pieces=pieces,
    )
