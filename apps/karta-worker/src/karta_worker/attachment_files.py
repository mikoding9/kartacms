"""What a photo or PDF is, and the files kept of it (D-187), in one place.

``attachment_process`` looks at one uploaded file with this, and ``attachment_import`` at
each file of a zip (D-190), so that what is refused, what is made of a photo and how it is
named never differ.

The content decides what a file is; the name and the declared type say nothing. JPEG, PNG,
WebP and PDF are taken. A photo goes to :mod:`karta_worker.picture`, **in a process of its
own** with a timeout and a memory limit. It writes two WebP versions without metadata.
"""

from __future__ import annotations

import hashlib
import json
import logging
import os
import signal
import sys
from collections.abc import Callable, Mapping
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from karta_worker import gdal
from karta_worker.storage import Storage

log = logging.getLogger(__name__)

PICTURE_TIMEOUT_SECONDS = 60.0

# karta-app's setting too, which has the same default and limits (D-186).
MAX_BYTES_ENV = "KARTA_ATTACHMENT_MAX_BYTES"
DEFAULT_MAX_BYTES = 20 * 1024**2
MOST_MAX_BYTES = 200 * 1024**2
PER_FEATURE_ENV = "KARTA_ATTACHMENTS_PER_FEATURE"
DEFAULT_PER_FEATURE = 20
MOST_PER_FEATURE = 200

# A PDF may have something before its header; readers look this far.
PDF_HEADER_WITHIN = 1024
CONTENT_TYPES = {
    "JPEG": "image/jpeg",
    "PNG": "image/png",
    "WEBP": "image/webp",
    "PDF": "application/pdf",
}
EXTENSIONS = {"JPEG": "jpg", "PNG": "png", "WEBP": "webp", "PDF": "pdf"}
# The brands of the HEIF family, at byte 8 of the file: HEIC, HEIF and AVIF.
HEIF_BRANDS = frozenset(
    b"heic heix hevc hevx heim heis hevm hevs mif1 mif2 msf1 miaf avif avis".split()
)
# The decoder broke on the file. SIGKILL is not here: the system sends that when the
# machine is out of memory, which is not the file's fault.
CRASHES = frozenset({signal.SIGSEGV, signal.SIGABRT, signal.SIGBUS, signal.SIGFPE, signal.SIGILL})

HEIC_REFUSED = "HEIC, HEIF and AVIF pictures can't be used. Save it as JPEG and add it again."
TYPE_REFUSED = "Only JPEG, PNG and WebP pictures and PDF files can be added."
EMPTY_REFUSED = "The file is empty."
UNREADABLE_REFUSED = "The picture can't be read. It may be damaged."
SLOW_REFUSED = "The picture took too long to read. Save it again as JPEG and add that."


class Refused(Exception):
    """The file can't be used; the message is for people."""


@dataclass(frozen=True, slots=True)
class Limits:
    max_bytes: int = DEFAULT_MAX_BYTES
    per_feature: int = DEFAULT_PER_FEATURE

    @classmethod
    def from_env(cls, env: Mapping[str, str] | None = None) -> Limits:
        env = os.environ if env is None else env

        def number(name: str, default: int, most: int) -> int:
            text = env.get(name, "").strip()
            if not text:
                return default
            if not text.isascii() or not text.isdigit() or not 1 <= int(text) <= most:
                raise ValueError(f"{name} must be a whole number from 1 to {most}, got {text!r}")
            return int(text)

        return cls(
            max_bytes=number(MAX_BYTES_ENV, DEFAULT_MAX_BYTES, MOST_MAX_BYTES),
            per_feature=number(PER_FEATURE_ENV, DEFAULT_PER_FEATURE, MOST_PER_FEATURE),
        )


def file_type(head: bytes) -> str:
    """``JPEG``, ``PNG``, ``WEBP`` or ``PDF``, from the first bytes; else :class:`Refused`."""
    if head.startswith(b"\xff\xd8\xff"):
        return "JPEG"
    if head.startswith(b"\x89PNG\r\n\x1a\n"):
        return "PNG"
    if head[:4] == b"RIFF" and head[8:12] == b"WEBP":
        return "WEBP"
    if head[4:8] == b"ftyp" and head[8:12] in HEIF_BRANDS:
        raise Refused(HEIC_REFUSED)
    # A zip with a PDF in it says %PDF- near its start too.
    if b"%PDF-" in head[:PDF_HEADER_WITHIN] and not head.startswith(b"PK\x03\x04"):
        return "PDF"
    raise Refused(TYPE_REFUSED)


def picture_args(form: str, original: Path, large: Path, small: Path) -> list[str]:
    # -I: nothing in the directory it starts in, or in PYTHON* variables, is imported.
    return [
        *(sys.executable, "-I", "-m", "karta_worker.picture"),
        *(form, str(original), str(large), str(small)),
    ]


@dataclass(frozen=True, slots=True)
class Looked:
    """A file that can be used: what it is, and the versions made of a photo."""

    form: str
    original: Path
    content_hash: str
    width: int | None = None
    height: int | None = None
    versions: dict[str, Path] = field(default_factory=dict)

    @property
    def kind(self) -> str:
        return "pdf" if self.form == "PDF" else "image"


def look(original: Path, tmp: Path, *, timeout: float, should_stop: Callable[[], bool]) -> Looked:
    """Looks at one file, and writes a photo's versions into ``tmp``.

    Raises :class:`Refused` when the file can't be used, :class:`gdal.ToolCancelled` when
    ``should_stop`` said so; anything else is a fault of ours.
    """
    with original.open("rb") as f:
        form = file_type(f.read(PDF_HEADER_WITHIN))
        f.seek(0)
        content_hash = hashlib.file_digest(f, "sha256").hexdigest()
    if form == "PDF":
        return Looked(form, original, content_hash)
    versions = {name: tmp / f"{name}.webp" for name in ("large", "small")}
    size = _picture(form, original, versions, timeout, should_stop)
    return Looked(form, original, content_hash, *size, versions)


def _picture(
    form: str,
    original: Path,
    versions: dict[str, Path],
    timeout: float,
    should_stop: Callable[[], bool],
) -> tuple[int, int]:
    try:
        done = gdal.run_tool(
            picture_args(form, original, versions["large"], versions["small"]),
            env=gdal.tool_environment(),
            timeout=timeout,
            should_stop=should_stop,
            poll=0.1,
        )
    except gdal.ToolTimeout as e:
        raise Refused(SLOW_REFUSED) from e
    except gdal.ToolFailed as e:
        if -e.result.returncode in CRASHES:
            raise Refused(UNREADABLE_REFUSED) from e
        raise
    said = json.loads(done.stdout)
    if "refused" in said:
        log.info("a picture was refused: %s", done.stderr.strip()[-500:] or said["refused"])
        raise Refused(str(said["refused"]))
    return int(said["width"]), int(said["height"])


def store(
    storage: Storage, looked: Looked, *, folder: str, run: str, uploaded: list[str]
) -> dict[str, Any]:
    """Stores the versions, and the very bytes that were looked at; returns their columns.

    ``folder`` is ``attachments/<layer>/<attachment>``. ``run`` names the attempt and is in
    each key (rule 7), so a run that loses deletes its own files, never the winner's. Each
    key is in ``uploaded`` before anything is stored under it.
    """

    def put(name: str, path: Path, form: str) -> str:
        key = f"{folder}/{name}-{run}.{EXTENSIONS[form]}"
        uploaded.append(key)
        storage.put_file(key, path, CONTENT_TYPES[form])
        return key

    keys = {name: put(name, path, "WEBP") for name, path in looked.versions.items()}
    return {
        "kind": looked.kind,
        "content_type": CONTENT_TYPES[looked.form],
        "content_hash": looked.content_hash,
        "width": looked.width,
        "height": looked.height,
        "large_key": keys.get("large"),
        "small_key": keys.get("small"),
        "versions_size": sum(path.stat().st_size for path in looked.versions.values()),
        "original_key": put("original", looked.original, looked.form),
    }


__all__ = [
    "Limits",
    "Looked",
    "Refused",
    "file_type",
    "look",
    "picture_args",
    "store",
]
