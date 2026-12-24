# Generated from packages/schemas/jobs. Do not edit; run `pnpm codegen`.

from __future__ import annotations

from enum import Enum
from uuid import UUID

from pydantic import BaseModel, ConfigDict, Field


class Action(Enum):
    add = "add"
    rename = "rename"
    remove = "remove"


class Type(Enum):
    text = "text"
    integer = "integer"
    decimal = "decimal"
    boolean = "boolean"
    date = "date"
    datetime = "datetime"


class LayerFieldsJob(BaseModel):
    model_config = ConfigDict(
        extra="forbid",
    )
    job_id: UUID = Field(..., description="The id of the row in karta.jobs that records this run.")
    layer_id: UUID = Field(..., description="The layer whose field changes.")
    action: Action = Field(..., description="What to do with the field.")
    name: str = Field(
        ...,
        description="The field, by its exact name. For add, the new field's name.",
        max_length=63,
        min_length=1,
    )
    new_name: str | None = Field(
        None,
        description="The name a rename gives the field; only for rename.",
        max_length=63,
        min_length=1,
    )
    type: Type | None = Field(
        None,
        description="The type of an added field; only for add. They become text, bigint, double precision, boolean, date and timestamptz.",
    )
