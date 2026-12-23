# Generated from packages/schemas/jobs. Do not edit; run `pnpm codegen`.

from __future__ import annotations

from typing import Any
from uuid import UUID

from pydantic import BaseModel, ConfigDict, Field


class ExportJob(BaseModel):
    model_config = ConfigDict(
        extra="forbid",
    )
    job_id: UUID = Field(..., description="The id of the row in karta.jobs that records this run.")
    export_id: UUID = Field(..., description="The row in karta.exports to fill in.")
    rules: list[dict[str, Any]] = Field(
        ...,
        description="Row rules every exported row must match, all of them: the requester's export rule, resolved when the export was created (D-099), which for a member of several teams may be an any of their teams' rules (D-166), and the export's own area and filters (D-098). Empty for the whole layer.",
    )
