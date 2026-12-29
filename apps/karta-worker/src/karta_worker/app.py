"""Entry point: `python -m karta_worker` runs the worker, `--check-tools` checks the image."""

import logging
import os
import sys

from hatchet_sdk import Hatchet

from karta_worker import (
    attachment_files,
    grants,
    loads,
    raster,
    recipe_raster,
    temp_files,
    tool_client,
    tool_registry,
    tools,
)
from karta_worker.schedule import reconcile_schedules
from karta_worker.slots import slots_from_env
from karta_worker.startup import (
    ServiceUnavailable,
    check_storage,
    refuse_example_secrets,
    wait_for_services,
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


def main(argv: list[str] | None = None) -> None:
    args = sys.argv[1:] if argv is None else argv
    logging.basicConfig(level=os.environ.get("KARTA_LOG_LEVEL", "INFO"))

    if args == ["--check-tools"]:
        sys.exit(0 if tools.check() else 1)

    # Refuse to start with a grace period that a cached catalog or a signed URL
    # could outlive (D-052, D-081), or with a schedule Hatchet would reject.
    # Nor with the secrets of .env.example on a public address (D-223).
    try:
        refuse_example_secrets()
        cleanup.check_settings()
        vector_tile_build.build_timeout_seconds()
        export.ExportSettings.from_env()
        raster.RasterLimits.from_env()
        attachment_files.Limits.from_env()
        slots = slots_from_env()
        loads.at_once_from_env()
        recipe_run.max_features_from_env()
        recipe_run.timeout_from_env()
        recipe_run.max_bytes_from_env()
        recipe_raster.max_pixels_from_env()
        tool_client.tools_from_env()
        tool_client.max_bytes_from_env()
    except ValueError as e:
        sys.exit(f"karta-worker cannot start: {e}")

    if not os.environ.get("HATCHET_CLIENT_TOKEN"):
        sys.exit(
            "HATCHET_CLIENT_TOKEN is not set. Run deploy/hatchet/create-token.sh, "
            "then `docker compose up -d`."
        )

    # Any Compose combination may start the worker before its services (D-144).
    try:
        wait_for_services()
    except ServiceUnavailable as e:
        sys.exit(f"karta-worker cannot start: {e}")

    # Says in the log what the storage key may not do (D-221); it stops nothing.
    check_storage()

    # Tables loaded before D-127 get the editing grants too; never fatal.
    grants.sweep_at_start()
    temp_files.drop_leftovers()
    tool_registry.start()

    hatchet = Hatchet()
    workflows = [
        *noop.register(hatchet),
        *vector_ingest.register(hatchet),
        *drop_uploaded_table.register(hatchet),
        *layer_create.register(hatchet),
        *layer_fields.register(hatchet),
        *sprite_build.register(hatchet),
        *glyph_build.register(hatchet),
        *tile_cache_purge.register(hatchet),
        *vector_tile_build.register(hatchet),
        *raster_build.register(hatchet),
        *recipe_run.register(hatchet),
        *export.register(hatchet),
        *attachment_process.register(hatchet),
        *attachment_import_read.register(hatchet),
        *attachment_import.register(hatchet),
        *cleanup.register(hatchet),
    ]
    # Switching a schedule off stops it on Hatchet's side too (D-112).
    reconcile_schedules(
        hatchet,
        {
            cleanup.TASK_NAME: cleanup.cleanup_crons(),
            # Folded into the cleanup (D-247). Hatchet keeps the cron of a task that is gone.
            "tile_cache_sweep": [],
        },
    )
    worker = hatchet.worker("karta-worker", workflows=workflows, slots=slots)
    worker.start()
