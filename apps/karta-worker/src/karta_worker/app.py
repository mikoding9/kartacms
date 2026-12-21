"""Entry point: `python -m karta_worker` runs the worker, `--check-tools` checks the image."""

import logging
import os
import sys

from hatchet_sdk import Hatchet

from karta_worker import tools
from karta_worker.tasks import (
    drop_uploaded_table,
    glyph_build,
    noop,
    sprite_build,
    tile_cache_purge,
    vector_ingest,
)


def main(argv: list[str] | None = None) -> None:
    args = sys.argv[1:] if argv is None else argv
    logging.basicConfig(level=os.environ.get("KARTA_LOG_LEVEL", "INFO"))

    if args == ["--check-tools"]:
        sys.exit(0 if tools.check() else 1)

    if not os.environ.get("HATCHET_CLIENT_TOKEN"):
        sys.exit(
            "HATCHET_CLIENT_TOKEN is not set. Run deploy/hatchet/create-token.sh, "
            "then `docker compose up -d`."
        )

    hatchet = Hatchet()
    workflows = [
        *noop.register(hatchet),
        *vector_ingest.register(hatchet),
        *drop_uploaded_table.register(hatchet),
        *sprite_build.register(hatchet),
        *glyph_build.register(hatchet),
        *tile_cache_purge.register(hatchet),
    ]
    worker = hatchet.worker("karta-worker", workflows=workflows)
    worker.start()
