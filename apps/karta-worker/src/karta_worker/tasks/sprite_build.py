"""sprite_build: build a sprite set's sheets with spreet (D-063).

Flow (M3 contract):

1. Mark the job ``running`` (guarded); a cancelled or finished job returns at once.
2. Read the set's icons and download each SVG into a temp dir as ``<icon name>.svg``.
   The names were checked by ``karta-app``; they are checked again here, so a
   file is only ever written inside the temp dir.
3. Run spreet twice, at 1x and ``--retina`` (2x), with ``--sdf`` when the set's icons
   are recolourable (D-149): ``sprite.json``, ``sprite.png``,
   ``sprite@2x.json``, ``sprite@2x.png``. A set without icons gets a valid empty
   sprite instead: ``{}`` and a 1x1 transparent PNG (spreet refuses an empty dir).
4. Upload them under a new key, ``sprites/<set id>/builds/<new uuid>/`` (rule 7).
5. One transaction (D-049): the set's ``storage_prefix`` and ``revision + 1``, the
   job ``succeeded`` with ``{revision, icons}``, and the catalog NOTIFY.

Runs for one set are serialised by Hatchet (a concurrency key on the set id), so
an older build can never replace a newer one. Old builds are left for the
cleanup task (rule 7). Retries are off; the timeout is 10 minutes.
"""

from __future__ import annotations

import json
import logging
import re
import struct
import tempfile
import time
import uuid
import zlib
from collections.abc import Callable
from datetime import timedelta
from pathlib import Path
from typing import Any

from hatchet_sdk import ConcurrencyStrategy, Context, Hatchet
from hatchet_sdk.runnables.workflow import BaseWorkflow

from karta_job_types import SpriteBuildJob
from karta_worker import gdal, messages
from karta_worker.db import Database
from karta_worker.jobs import JobNotRunning, JobRecord
from karta_worker.storage import Storage
from karta_worker.waiting import WAIT_LIMIT

log = logging.getLogger(__name__)

TASK_NAME = "sprite_build"
TIMEOUT_SECONDS = 600
# The tool stops a little before Hatchet's timeout, so the task can record the failure.
CLEANUP_MARGIN_SECONDS = 30

ICON_NAME = re.compile(r"^[a-z0-9_-]{1,64}$")
OUTPUTS = {
    "sprite.json": "application/json",
    "sprite.png": "image/png",
    "sprite@2x.json": "application/json",
    "sprite@2x.png": "image/png",
}


class SpriteError(Exception):
    """A failure with a message for people."""


class SpriteFault(Exception):
    """A fault of the tool, for the log; people read ``NOT_PREPARED``."""


NOT_PREPARED = messages.internal_error("The icons could not be prepared.")


def spreet_args(input_dir: Path, output_base: Path, *, retina: bool, sdf: bool) -> list[str]:
    """spreet 0.14: ``spreet [--retina] [--sdf] <dir of SVGs> <output name without extension>``."""
    args = ["spreet"]
    if retina:
        args.append("--retina")
    if sdf:
        args.append("--sdf")
    return [*args, "--minify-index-file", str(input_dir), str(output_base)]


def icon_path(directory: Path, name: str) -> Path:
    """``<directory>/<name>.svg``, only for a valid icon name."""
    if not ICON_NAME.match(name):
        raise SpriteError(f'The icon name "{name[:64]}" is not valid.')
    path = directory / f"{name}.svg"
    if path.parent != directory:
        raise SpriteError(f'The icon name "{name}" is not valid.')
    return path


def build_prefix(set_id: str, build_id: str | None = None) -> str:
    return f"sprites/{set_id}/builds/{build_id or uuid.uuid4()}"


def transparent_png(width: int = 1, height: int = 1) -> bytes:
    """A fully transparent RGBA PNG."""

    def chunk(kind: bytes, data: bytes) -> bytes:
        body = kind + data
        return struct.pack(">I", len(data)) + body + struct.pack(">I", zlib.crc32(body))

    raw = b"".join(b"\0" + b"\0\0\0\0" * width for _ in range(height))
    header = struct.pack(">IIBBBBB", width, height, 8, 6, 0, 0, 0)
    return (
        b"\x89PNG\r\n\x1a\n"
        + chunk(b"IHDR", header)
        + chunk(b"IDAT", zlib.compress(raw))
        + chunk(b"IEND", b"")
    )


def write_empty_sprite(out: Path) -> None:
    for ratio in ("", "@2x"):
        (out / f"sprite{ratio}.json").write_text("{}")
        (out / f"sprite{ratio}.png").write_bytes(transparent_png())


def check_index(path: Path, names: set[str], ratio: int) -> None:
    """spreet's index must list exactly the icons, at the right pixel ratio."""
    try:
        index = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError) as e:
        raise SpriteFault("spreet wrote an unreadable index.") from e
    if not isinstance(index, dict):
        raise SpriteFault("spreet wrote an unreadable index.")
    missing = sorted(names - set(index))
    if missing:
        shown = ", ".join(missing[:5])
        more = f" and {len(missing) - 5} more" if len(missing) > 5 else ""
        raise SpriteError(
            f"These icons could not be drawn: {shown}{more}. Delete them, or save them again as "
            "plain SVG and upload them."
        )
    if set(index) - names or any(v.get("pixelRatio") != ratio for v in index.values()):
        raise SpriteFault("spreet wrote an unexpected index.")


class SpriteBuild:
    def __init__(
        self,
        payload: SpriteBuildJob,
        *,
        db: Database,
        storage: Storage,
        run_id: str | None,
        stop: Callable[[], bool] | None,
        timeout: float,
    ) -> None:
        self.set_id = str(payload.sprite_set_id)
        self.job_id = str(payload.job_id)
        self.db = db
        self.storage = storage
        self.run_id = run_id
        self.stop = stop or (lambda: False)
        self.job = JobRecord(payload.job_id, lambda: db.connect())
        self.deadline = time.monotonic() + timeout
        self.uploaded: list[str] = []

    def should_stop(self) -> bool:
        return self.stop() or not self.job.heartbeat()

    def run(self) -> dict[str, Any]:
        if self.job.start(self.run_id) is None:
            log.info("job %s is not queued or running; nothing to do", self.job_id)
            return {"status": "skipped"}
        try:
            with tempfile.TemporaryDirectory(prefix="karta-sprite-") as tmp:
                return self._run(Path(tmp))
        except JobNotRunning, gdal.ToolCancelled:
            return self._stopped()
        except SpriteError as e:
            self._failed(str(e))
            raise
        except gdal.ToolTimeout as e:
            self._failed(
                "Preparing the icons took too long. Retry the job, or remove very detailed icons."
            )
            raise SpriteError("timeout") from e
        except Exception as e:
            log.exception("sprite_build %s failed", self.job_id)
            self._failed(NOT_PREPARED)
            raise SpriteError("internal error") from e

    def _run(self, tmp: Path) -> dict[str, Any]:
        icons_dir, out = tmp / "icons", tmp / "out"
        icons_dir.mkdir()
        out.mkdir()
        with self.db.connect() as conn:
            found = conn.execute(
                "SELECT sdf FROM karta.sprite_sets WHERE id = %s", (self.set_id,)
            ).fetchone()
            icons = conn.execute(
                "SELECT name, storage_key FROM karta.icons WHERE sprite_set_id = %s ORDER BY name",
                (self.set_id,),
            ).fetchall()
        if found is None:
            raise SpriteError("The sprite set no longer exists.")

        names = set()
        for icon in icons:
            path = icon_path(icons_dir, icon["name"])
            path.write_bytes(self.storage.get(icon["storage_key"]))
            names.add(icon["name"])
            self.job.progress(0.4 * len(names) / max(len(icons), 1))
        if self.should_stop():
            raise gdal.ToolCancelled("spreet")

        if icons:
            for retina, base, ratio in ((False, "sprite", 1), (True, "sprite@2x", 2)):
                self._spreet(spreet_args(icons_dir, out / base, retina=retina, sdf=found["sdf"]))
                check_index(out / f"{base}.json", names, ratio)
            self.job.progress(0.7)
        else:
            write_empty_sprite(out)

        prefix = build_prefix(self.set_id)
        for filename, content_type in OUTPUTS.items():
            path = out / filename
            if not path.is_file():
                raise SpriteFault(f"spreet did not write {filename}.")
            key = f"{prefix}/{filename}"
            self.uploaded.append(key)
            self.storage.put(key, path.read_bytes(), content_type)
        self.job.progress(0.9)

        with self.db.transaction() as conn:
            row = conn.execute(
                "UPDATE karta.sprite_sets "
                "SET storage_prefix = %s, revision = revision + 1, updated_at = now() "
                "WHERE id = %s RETURNING revision",
                (prefix, self.set_id),
            ).fetchone()
            if row is None:
                raise SpriteError("The sprite set no longer exists.")
            result = {"revision": row["revision"], "icons": len(icons)}
            self.job.complete(conn, result)
            conn.execute(
                "SELECT pg_notify('karta_catalog', %s)",
                (json.dumps({"entity": "sprite_set", "id": self.set_id, "action": "update"}),),
            )
        self.uploaded.clear()  # they belong to the set now
        log.info("job %s: built sprite set %s, revision %s", self.job_id, self.set_id, result)
        return result

    def _spreet(self, args: list[str]) -> None:
        remaining = self.deadline - time.monotonic() - CLEANUP_MARGIN_SECONDS
        if remaining <= 0:
            raise gdal.ToolTimeout("spreet", 0)
        try:
            gdal.run_tool(
                args,
                env=gdal.tool_environment(),
                timeout=remaining,
                should_stop=self.should_stop,
            )
        except gdal.ToolFailed as e:
            log.warning("job %s: spreet: %s", self.job_id, e.result.stderr[-2000:])
            raise SpriteError(
                "The icons could not be drawn. One of them may be damaged: delete the ones you "
                "added last, or save them again as plain SVG and upload them."
            ) from e

    def _delete_uploaded(self) -> None:
        for key in self.uploaded:
            try:
                self.storage.delete(key)
            except Exception:
                log.exception("job %s: could not delete %s", self.job_id, key)
        self.uploaded.clear()

    def _failed(self, message: str) -> None:
        self._delete_uploaded()
        self.job.fail(message)

    def _stopped(self) -> dict[str, Any]:
        self._delete_uploaded()
        if self.job.cancelled or not self.job.is_running():
            log.info("job %s was cancelled", self.job_id)
            return {"status": "cancelled"}
        self.job.fail(messages.stopped())
        return {"status": "stopped"}


def run(
    payload: SpriteBuildJob,
    *,
    db: Database | None = None,
    storage: Storage | None = None,
    run_id: str | None = None,
    stop: Callable[[], bool] | None = None,
    timeout: float = TIMEOUT_SECONDS,
) -> dict[str, Any]:
    return SpriteBuild(
        payload,
        db=db or Database.from_env(),
        storage=storage or Storage.from_env(),
        run_id=run_id,
        stop=stop,
        timeout=timeout,
    ).run()


def register(hatchet: Hatchet) -> list[BaseWorkflow]:
    @hatchet.task(
        name=TASK_NAME,
        input_validator=SpriteBuildJob,
        execution_timeout=timedelta(seconds=TIMEOUT_SECONDS),
        schedule_timeout=WAIT_LIMIT,
        retries=0,  # a retry is a new run started from the API (contract)
        # One run per set at a time, in order: an older build never wins.
        concurrency=ConcurrencyStrategy(
            expression="input.sprite_set_id", max_runs=1, strategy="GROUP_ROUND_ROBIN"
        ),
    )
    def sprite_build(payload: SpriteBuildJob, ctx: Context) -> dict[str, Any]:
        return run(payload, run_id=ctx.workflow_run_id, stop=lambda: ctx.is_cancelled)

    return [sprite_build]


__all__ = [
    "SpriteError",
    "build_prefix",
    "check_index",
    "icon_path",
    "register",
    "run",
    "spreet_args",
    "transparent_png",
    "write_empty_sprite",
]
