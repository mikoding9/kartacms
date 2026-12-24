# Generated from packages/schemas/jobs. Do not edit; run `pnpm codegen`.

from __future__ import annotations

from enum import Enum
from uuid import UUID

from pydantic import BaseModel, ConfigDict, Field


class GeometryType(Enum):
    point = "point"
    line = "line"
    polygon = "polygon"


class Type(Enum):
    text = "text"
    integer = "integer"
    decimal = "decimal"
    boolean = "boolean"
    date = "date"
    datetime = "datetime"


class FieldModel(BaseModel):
    model_config = ConfigDict(
        extra="forbid",
    )
    name: str = Field(..., description="The field's name, as typed.", max_length=63, min_length=1)
    type: Type = Field(
        ...,
        description="They become text, bigint, double precision, boolean, date and timestamptz.",
    )


class LayerCreateJob(BaseModel):
    model_config = ConfigDict(
        extra="forbid",
    )
    job_id: UUID = Field(..., description="The id of the row in karta.jobs that records this run.")
    title: str = Field(
        ...,
        description="The layer's title; the table's name is made from it.",
        max_length=200,
        min_length=1,
    )
    team_id: UUID | None = Field(
        None,
        description="The team that gets read, export, write and manage on the layer (D-169). Without it the layer is for admins only.",
    )
    geometry_type: GeometryType = Field(
        ..., description="The kind of geometry. The column takes its multi form."
    )
    fields: list[FieldModel] = Field(
        ...,
        description="The layer's fields, in order. The key and the geometry are made besides.",
        max_length=200,
    )
