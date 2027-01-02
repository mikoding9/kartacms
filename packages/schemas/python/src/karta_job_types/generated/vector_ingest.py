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
        description="Re-ingest: the upload layer whose data this upload replaces (D-116). Absent for a new upload.",
    )
    team_id: UUID | None = Field(
        None,
        description="A new upload: the team that gets read, export and manage on each layer the job creates, and write (D-169). If the team is gone by then, the layers are for admins only and the result has team_gone. Absent: admins only. Never with layer_id.",
    )
    source_table: str | None = Field(
        None,
        description="Re-ingest: the table of the file to load, by its name in the file, when the file holds several (D-117). Absent: the file's only table.",
        max_length=1000,
        min_length=1,
    )
    source_srid: int | None = Field(
        None,
        description="The coordinate system the uploader chose for the file's coordinates, as a PostGIS SRID (D-119, D-281). It says how to read them and converts nothing, and it goes before the system the file names. Absent: the file's own; for a CSV, WGS84 (EPSG:4326). Never for KML, which is always WGS84.",
        ge=1,
        le=999999,
    )
    allow_dropped_columns: bool | None = Field(
        None,
        description="Re-ingest: go ahead when row rules, the feature-id column or the time attribute use columns the new data lacks; those permissions are deleted and the settings reset (D-117). Absent or false: such a replace is refused.",
    )
    keep_row_rules: bool | None = Field(
        None,
        description="Re-ingest: the person who asked isn't an admin, so a replace that would remove a row rule is refused, whatever allow_dropped_columns says (D-169).",
    )
    refuse_empty: bool | None = Field(
        None,
        description="Re-ingest: fail when the new data has no rows and the layer's data has some (D-176). A schedule sets it, since nobody looks at the file before it goes in.",
    )
    drop_attachments: bool | None = Field(
        None,
        description="Replace only: the person agreed that the layer's attachments go with its data (D-186). Without it, a layer that has attachments is not replaced.",
    )
