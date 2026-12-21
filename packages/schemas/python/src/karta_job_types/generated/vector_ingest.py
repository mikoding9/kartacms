# Generated from packages/schemas/jobs. Do not edit; run `pnpm codegen`.

from __future__ import annotations

from uuid import UUID

from pydantic import BaseModel, ConfigDict, Field


class VectorIngestJob(BaseModel):
    model_config = ConfigDict(
        extra="forbid",
    )
    job_id: UUID = Field(..., description="The id of the row in karta.jobs that records this run.")
    upload_id: UUID = Field(..., description="The id of the row in karta.uploads to load.")
    layer_id: UUID | None = Field(
        None,
        description="Reserved for re-ingest (a later milestone): the layer whose data the upload replaces. Absent for a new upload.",
    )
