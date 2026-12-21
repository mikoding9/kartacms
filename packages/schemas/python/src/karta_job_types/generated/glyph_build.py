# Generated from packages/schemas/jobs. Do not edit; run `pnpm codegen`.

from __future__ import annotations

from uuid import UUID

from pydantic import BaseModel, ConfigDict, Field


class GlyphBuildJob(BaseModel):
    model_config = ConfigDict(
        extra="forbid",
    )
    job_id: UUID = Field(..., description="The id of the row in karta.jobs that records this run.")
    font_id: UUID = Field(..., description="The id of the row in karta.fonts to build.")
