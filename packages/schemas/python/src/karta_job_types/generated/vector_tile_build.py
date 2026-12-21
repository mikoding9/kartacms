# Generated from packages/schemas/jobs. Do not edit; run `pnpm codegen`.

from __future__ import annotations

from uuid import UUID

from pydantic import BaseModel, ConfigDict, Field


class VectorTileBuildJob(BaseModel):
    model_config = ConfigDict(
        extra="forbid",
    )
    job_id: UUID = Field(..., description="The id of the row in karta.jobs that records this run.")
    layer_id: UUID = Field(..., description="The layer to publish.")
    max_zoom: int = Field(
        ...,
        description="The build's maximum zoom: at most the layer's maximum zoom and at most 16. The minimum zoom is the layer's.",
        ge=0,
        le=16,
    )
