"""The job errors that tasks share: what happened, then what to do."""

from __future__ import annotations

from pathlib import Path

import pytest

import karta_worker
from karta_worker import messages
from karta_worker.jobs import MAX_ERROR_LENGTH, safe_error
from karta_worker.tasks import (
    export,
    raster_build,
    recipe_run,
    sprite_build,
    vector_ingest,
    vector_tile_build,
)


@pytest.mark.parametrize(
    ("size", "text"),
    [
        (0, "0 B"),
        (1023, "1023 B"),
        (1024, "1 KB"),
        (2.4 * 1024**3, "2.4 GB"),
        (16 * 1024**3, "16 GB"),
        (5000 * 1024**4, "5000 TB"),
    ],
)
def test_size_text(size: float, text: str) -> None:
    assert messages.size_text(size) == text


def test_an_internal_error_says_what_to_do() -> None:
    assert messages.internal_error("The file could not be loaded.") == (
        "The file could not be loaded. Something went wrong in Karta. Retry the job. If it fails "
        "again, ask whoever runs this server to look up this job in the worker's log."
    )


def test_what_is_never_retried_is_not_told_to() -> None:
    """karta-app refuses to retry these (``neverRetried`` in jobs/service.ts)."""
    for step in (
        messages.NEW_EXPORT,
        messages.ADD_AGAIN,
        messages.SEND_ZIP_AGAIN,
        messages.NEXT_CLEANUP,
    ):
        assert "Retry" not in messages.internal_error("It failed.", step) + messages.stopped(step)
    assert "Retry" not in export.NOT_MADE + export.TOO_SLOW


def test_time_limits_name_their_setting() -> None:
    assert "KARTA_INGEST_TIMEOUT_SECONDS" in vector_ingest.TOO_SLOW
    assert "KARTA_BUILD_TIMEOUT_SECONDS" in raster_build.TOO_SLOW
    assert "KARTA_BUILD_TIMEOUT_SECONDS" in vector_tile_build.TOO_SLOW
    assert "KARTA_EXPORT_TIMEOUT_SECONDS" in export.TOO_SLOW


def test_messages_are_stored_whole() -> None:
    details = " Details: " + "x" * 300  # as gdal_message cuts them
    for text in (
        vector_ingest.unreadable("GeoJSON") + details,
        raster_build.TOO_SLOW,
        sprite_build.NOT_PREPARED,
        messages.UPLOAD_NOT_WAITING,
    ):
        assert len(text) <= MAX_ERROR_LENGTH
        assert safe_error(text) == text


def test_no_task_sends_a_person_to_the_log() -> None:
    for path in Path(karta_worker.__file__).parent.rglob("*.py"):
        assert "see the worker log" not in path.read_text(encoding="utf-8"), path.name


def test_a_made_layer_that_does_not_fit_says_whose_room_it_was() -> None:
    """D-263: the person's storage, or the installation's, with the sizes when they are known."""
    assert recipe_run.too_large(300 * 1024, 2 * 1024**2) == (
        "The result takes 2 MB, and you have 300 KB of storage left. Make it smaller, for "
        "example with a filter, or delete something you no longer need."
    )
    assert recipe_run.too_large(300 * 1024, installation=True) == (
        "The result takes more, and the installation has 300 KB of storage left for all its "
        "people together. Make it smaller, for example with a filter, or delete files that are "
        "no longer needed."
    )
    # So little that no layer fits: only what helps, and nothing of a size or a filter.
    assert recipe_run.too_large(15 * 1024, 24 * 1024, installation=True) == (
        "The result does not fit: the installation has 15 KB of storage left for all its "
        "people together. A layer takes about 40 KB at the least, for its table and its "
        "indexes, so no layer fits now. Ask an admin to make room, or delete files that are "
        "no longer needed."
    )
    assert recipe_run.too_large(20_000, 40_960) == (
        "The result does not fit: you have 20 KB of storage left. A layer takes about 40 KB "
        "at the least, for its table and its indexes, so no layer fits now. Delete something "
        "you no longer need."
    )
    assert "no layer fits" not in recipe_run.too_large(40 * 1024, 70_000)
