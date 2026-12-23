# Generated from packages/schemas/jobs. Do not edit; run `pnpm codegen`.

from __future__ import annotations

from enum import StrEnum
from uuid import UUID

from pydantic import BaseModel, ConfigDict, Field, RootModel


class Kind(StrEnum):
    imagery = "imagery"
    data = "data"
    multiband = "multiband"


class Band(RootModel[int]):
    root: int = Field(..., ge=1)


class Stretch(StrEnum):
    minmax = "minmax"
    percent = "percent"


class Settings(BaseModel):
    model_config = ConfigDict(
        extra="forbid",
    )
    kind: Kind = Field(
        ...,
        description="imagery: RGB(A) Byte, or a palette expanded to RGBA; data: one numeric band encoded for colour relief; multiband: three chosen bands stretched to RGB.",
    )
    elevation: bool | None = Field(
        None,
        description="data only: the band is elevation, so the starting style adds a hillshade.",
    )
    categorical: bool | None = Field(
        None,
        description="data only: the band holds class codes, not measurements, so it is never blended: the warp and the overviews use nearest. Proposed for a single 8-bit band without a colour table. Not with elevation.",
    )
    band: int | None = Field(
        None, description="data only: the band to encode, 1-based. Default 1.", ge=1
    )
    bands: list[Band] | None = Field(
        None,
        description="multiband only: the bands for red, green and blue, 1-based.",
        max_length=3,
        min_length=3,
    )
    stretch: Stretch | None = Field(
        None,
        description="multiband only: minmax uses each band's minimum and maximum; percent uses the 2nd and 98th percentiles.",
    )
    nodata: float | None = Field(
        None, description="Overrides the file's nodata value; null keeps the file's."
    )


class RasterBuildJob(BaseModel):
    model_config = ConfigDict(
        extra="forbid",
    )
    job_id: UUID = Field(..., description="The id of the row in karta.jobs that records this run.")
    upload_id: UUID = Field(
        ..., description="The id of the row in karta.uploads holding the raster."
    )
    layer_id: UUID | None = Field(
        None,
        description="The raster layer to rebuild: from its own upload (reprocess), or from a new upload that replaces its file (re-ingest, D-116). Absent for a new upload.",
    )
    team_id: UUID | None = Field(
        None,
        description="A new upload: the team that gets read, export and manage on each layer the job creates (D-169). If the team is gone by then, the layers are for admins only and the result has team_gone. Absent: admins only. Never with layer_id.",
    )
    settings: Settings | None = None
