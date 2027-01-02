"""Entry point: `python -m karta_worker` runs the worker, `--check-tools` checks the image."""

import logging
import os
import sys
from collections.abc import Callable
from typing import Any

from pydantic import BaseModel

import karta_job_types as types
from karta_worker import (
    attachment_files,
    grants,
    raster,
    recipe_raster,
    temp_files,
    tool_client,
    tool_registry,
    tools,
)
from karta_worker.db import Database
from karta_worker.queue import QueueWorker, Task, timeout_seconds
from karta_worker.startup import (
    ServiceUnavailable,
    check_storage,
    refuse_example_secrets,
    wait_for_database,
)
from karta_worker.tasks import (
    attachment_import,
    attachment_import_read,
    attachment_process,
    cleanup,
    drop_uploaded_table,
    export,
    glyph_build,
    layer_create,
    layer_fields,
    noop,
    raster_build,
    recipe_run,
    sprite_build,
    tile_cache_purge,
    vector_ingest,
    vector_tile_build,
)


def _task(model: type[BaseModel], run: Callable[..., Any]) -> Task:
    return lambda payload, **context: run(model.model_validate(payload), **context)


TASKS: dict[str, Task] = {
    "noop": _task(types.NoopJob, noop.run),
    "vector_ingest": _task(types.VectorIngestJob, vector_ingest.run),
    "drop_uploaded_table": _task(types.DropUploadedTableJob, drop_uploaded_table.run),
    "layer_create": _task(types.LayerCreateJob, layer_create.run),
    "layer_fields": _task(types.LayerFieldsJob, layer_fields.run),
    "sprite_build": _task(types.SpriteBuildJob, sprite_build.run),
    "glyph_build": _task(types.GlyphBuildJob, glyph_build.run),
    "tile_cache_purge": _task(types.TileCachePurgeJob, tile_cache_purge.run),
    "vector_tile_build": _task(types.VectorTileBuildJob, vector_tile_build.run),
    "raster_build": _task(types.RasterBuildJob, raster_build.run),
    "recipe_run": _task(types.RecipeRunJob, recipe_run.run),
    "export": _task(types.ExportJob, export.run),
    "attachment_process": _task(types.AttachmentProcessJob, attachment_process.run),
    "attachment_import_read": _task(types.AttachmentImportReadJob, attachment_import_read.run),
    "attachment_import": _task(types.AttachmentImportJob, attachment_import.run),
    "cleanup": lambda _payload, **context: cleanup.run(**context),
}


def main(argv: list[str] | None = None) -> None:
    args = sys.argv[1:] if argv is None else argv
    logging.basicConfig(level=os.environ.get("KARTA_LOG_LEVEL", "INFO"))

    if args == ["--check-tools"]:
        sys.exit(0 if tools.check() else 1)

    # Refuse to start with a grace period that a cached catalog or a signed URL
    # could outlive (D-052, D-081), or with a schedule that is none.
    # Nor with the secrets of .env.example on a public address (D-223).
    try:
        refuse_example_secrets()
        cleanup.check_settings()
        timeout_seconds("vector_tile_build")  # of the build that follows a load
        export.ExportSettings.from_env()
        raster.RasterLimits.from_env()
        attachment_files.Limits.from_env()
        recipe_run.max_features_from_env()
        recipe_run.max_bytes_from_env()
        recipe_raster.max_pixels_from_env()
        tool_client.tools_from_env()
        tool_client.max_bytes_from_env()
    except ValueError as e:
        sys.exit(f"karta-worker cannot start: {e}")

    # Any Compose combination may start the worker before its services (D-144).
    db = Database.from_env()
    try:
        wait_for_database(db)
    except ServiceUnavailable as e:
        sys.exit(f"karta-worker cannot start: {e}")

    # Says in the log what the storage key may not do (D-221); it stops nothing.
    check_storage()

    # Tables loaded before D-127 get the editing grants too; never fatal.
    grants.sweep_at_start()
    temp_files.drop_leftovers()
    tool_registry.start()

    QueueWorker(db, TASKS, {cleanup.TASK_NAME: cleanup.cleanup_cron()}).run()
