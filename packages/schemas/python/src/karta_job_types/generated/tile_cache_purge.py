# Generated from packages/schemas/jobs. Do not edit; run `pnpm codegen`.

from __future__ import annotations

from enum import StrEnum
from uuid import UUID

from pydantic import BaseModel, ConfigDict, Field


class Scope(StrEnum):
    stale = "stale"
    all = "all"


class TileCachePurgeJob(BaseModel):
    model_config = ConfigDict(
        extra="forbid",
    )
    job_id: UUID = Field(..., description="The id of the row in karta.jobs that records this run.")
    layer_id: UUID | None = Field(
        None, description="The layer to purge. Absent for the sweep over all layers."
    )
    scope: Scope | None = Field(
        "stale",
        description="stale: tiles of old revisions, tiles past the layer's maximum age, and all tiles of a layer that is not cached or no longer exists. all: every tile of the layer (emptying its cache); needs layer_id.",
    )
