"""Job errors that several tasks share: what happened, then what to do.

People read them on the job's page and beside the upload or the font, so they name no
tools, ids or tables. What an operator needs goes to the log, always with the job's id.
"""

from __future__ import annotations

from karta_worker.brand import APP_NAME

RETRY = "Retry the job."
# What is never retried, as ``neverRetried`` in karta-app's jobs/service.ts says it.
NEW_EXPORT = "Start a new export."
ADD_AGAIN = "Add the file again."
SEND_ZIP_AGAIN = "Send the zip again."
NEXT_CLEANUP = "The next cleanup runs on schedule."
NEXT_SWEEP = "The next sweep runs on schedule."

TABLE_GONE = (
    "The layer's table is not in the database any more. Ask an admin: the table must be put "
    "back, or the layer deleted."
)
COLUMN_GONE = (
    "The layer's table has lost a column. Refresh the layer, or ask an admin to, then try again."
)
UPLOAD_NOT_WAITING = (
    "This file can't be used now: it was loaded already, or its upload never finished. "
    "Upload it again."
)
UPLOAD_CHANGED = (
    "The upload was changed or deleted while it was being loaded. Upload the file again."
)


def internal_error(what: str, next_step: str = RETRY) -> str:
    """A fault of ours: ``what`` could not be done. The cause must be in the log."""
    return (
        f"{what} Something went wrong in {APP_NAME}. {next_step} If it fails again, ask "
        "whoever runs this server to look up this job in the worker's log."
    )


def stopped(next_step: str = RETRY) -> str:
    """Hatchet stopped the run: its time was up, the worker shut down, or someone did it there."""
    return (
        "The job was stopped before it finished. It may have taken too long, or the worker "
        f"was restarted. {next_step}"
    )


def more_time(setting: str) -> str:
    """The end of a sentence: who can raise a time limit, and how."""
    return f"ask whoever runs this server to raise {setting}"


def size_text(size: float) -> str:
    """As the panel writes sizes: ``2.4 GB``."""
    units = ("bytes", "KB", "MB", "GB", "TB")
    unit = 0
    while size >= 1024 and unit < len(units) - 1:
        size /= 1024
        unit += 1
    text = f"{size:.1f}".removesuffix(".0") if unit > 0 and size < 10 else f"{size:.0f}"
    return f"{text} {units[unit]}"
