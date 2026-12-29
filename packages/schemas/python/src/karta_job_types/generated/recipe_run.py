# Generated from packages/schemas/jobs. Do not edit; run `pnpm codegen`.

from __future__ import annotations

from enum import StrEnum
from typing import Any
from uuid import UUID

from pydantic import BaseModel, ConfigDict, Field


class MaxBytesOf(StrEnum):
    installation = "installation"


class RecipeRunJob(BaseModel):
    model_config = ConfigDict(
        extra="forbid",
    )
    job_id: UUID = Field(..., description="The id of the row in karta.jobs that records this run.")
    recipe: dict[str, Any] = Field(
        ...,
        description="The recipe, as recipes/recipe.schema.json defines it. karta-app validates it before queuing; the worker refuses anything else.",
    )
    layer_id: UUID | None = Field(
        None, description="The made layer whose data is made again. Absent: a new layer."
    )
    title: str | None = Field(
        None, description="A new layer: its title.", max_length=200, min_length=1
    )
    team_id: UUID | None = Field(
        None,
        description="A new layer: the team that gets read, export and manage on it (D-169). Absent: admins only.",
    )
    owner_id: UUID = Field(
        ...,
        description="The person whose rights the run uses and whose storage the result counts for.",
    )
    follow: bool | None = Field(
        None, description="A new layer: make it again when a source changes."
    )
    max_bytes: int | None = Field(
        None,
        description="The most the result may take, from the person's storage limit (D-196) or the installation's (D-263), whichever leaves less. Absent: no limit.",
        ge=0,
    )
    max_bytes_of: MaxBytesOf | None = Field(
        None,
        description="Whose limit max_bytes comes from, so that a result that is too large says which one was in the way. Absent: the person's.",
    )
