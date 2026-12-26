"""The job errors that tasks share: what happened, then what to do."""

from __future__ import annotations

from pathlib import Path

import pytest

import karta_worker
from karta_worker import messages
from karta_worker.jobs import MAX_ERROR_LENGTH, safe_error
from karta_worker.tasks import export, raster_build, sprite_build, vector_ingest, vector_tile_build


@pytest.mark.parametrize(
    ("size", "text"),
    [
        (0, "0 bytes"),
        (1023, "1023 bytes"),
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
        messages.NEXT_SWEEP,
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
