"""Running the GDAL command-line tools on untrusted uploads (D-059).

Every upload is untrusted input to GDAL. The hardening, in layers:

- **Drivers**: each run names its allowed input drivers with ``-if``, so GDAL
  never probes the file with any other driver. VRT (and every other driver that
  can point at other files or URLs) is never in the list.
- **Network and files**: ``CPL_VSIL_CURL_ALLOWED_FILENAME`` is set to the one
  ``/vsis3/`` object being read. Every network file system in GDAL
  (``/vsis3/``, ``/vsicurl/``, ``/vsigs/``, ...) refuses any other path, so a file
  cannot make GDAL fetch a URL or another object. Remote resources may not
  point at local files (``GDAL_ALLOW_REMOTE_RESOURCE_TO_ACCESS_LOCAL_FILE``),
  SQLite-based formats may not reach other files (``OGR_SQLITE_ALLOW_EXTERNAL_ACCESS``),
  and VRT's Python and raw-file features are off as a second line of defence.
  ``GDAL_DISABLE_READDIR_ON_OPEN=EMPTY_DIR`` (from the storage settings) stops
  GDAL listing the "directory" around the file.
- **Time**: every subprocess has a timeout and is killed, with its process
  group, when it runs over or the job is cancelled.
- **Secrets**: the storage credentials and the database password go into the
  tool's environment, not its command line (other processes can read a command
  line). The tool's environment is built from scratch: only ``PATH``, locale
  and the GDAL/PROJ data settings are inherited, never ``KARTA_*`` or
  ``KARTA_*``.
"""

from __future__ import annotations

import codecs
import logging
import os
import re
import signal
import subprocess
import threading
import time
from collections.abc import Callable, Mapping, Sequence
from dataclasses import dataclass
from typing import Literal, Protocol

from karta_worker.storage import Storage

log = logging.getLogger(__name__)

__all__ = [
    "CREDENTIAL_OPTIONS",
    "ProgressParser",
    "ProgressReader",
    "ToolCancelled",
    "ToolFailed",
    "ToolResult",
    "ToolTimeout",
    "hardened_read_config",
    "run_tool",
    "tool_environment",
]

# GDAL options that hold credentials: passed through the environment only.
CREDENTIAL_OPTIONS = frozenset({"AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "AWS_SESSION_TOKEN"})

# Inherited by the tool's process; everything else is dropped.
_INHERITED = (
    "PATH",
    "HOME",
    "LANG",
    "LC_ALL",
    "TZ",
    "TMPDIR",
    "GDAL_DATA",
    "PROJ_DATA",
    "PROJ_LIB",
)

STDERR_LIMIT = 64 * 1024
# A report of a file (``-json``) is as long as the file makes it, and read into memory whole.
STDOUT_LIMIT = 16 * 1024**2
OUTPUT_TOO_LARGE = (
    "ERROR 1: It takes too much text to describe the file. It has too many layers or fields."
)


def hardened_read_config(storage: Storage, remote_path: str) -> dict[str, str]:
    """GDAL options for reading one upload, ``remote_path`` (``/vsis3/bucket/key``).

    The storage settings from :meth:`Storage.gdal_config`, plus the hardening
    described in this module's docstring.
    """
    if not remote_path.startswith("/vsis3/"):
        raise ValueError("remote_path must be a /vsis3/ path")
    return {
        **storage.gdal_config(),
        # The only remote object any GDAL network file system may open.
        "CPL_VSIL_CURL_ALLOWED_FILENAME": remote_path,
        "GDAL_ALLOW_REMOTE_RESOURCE_TO_ACCESS_LOCAL_FILE": "NO",
        "OGR_SQLITE_ALLOW_EXTERNAL_ACCESS": "NO",
        "GDAL_VRT_ENABLE_PYTHON": "NO",
        "GDAL_VRT_ENABLE_RAWRASTERBAND": "NO",
        "GDAL_HTTP_CONNECTTIMEOUT": "10",
        "GDAL_HTTP_TIMEOUT": "120",
        "GDAL_HTTP_MAX_RETRY": "3",
        "GDAL_HTTP_RETRY_DELAY": "1",
    }


def config_args(config: Mapping[str, str]) -> list[str]:
    """Non-secret options as ``--config KEY VALUE`` arguments."""
    args: list[str] = []
    for name, value in config.items():
        if name not in CREDENTIAL_OPTIONS:
            args += ["--config", name, value]
    return args


def tool_environment(
    config: Mapping[str, str] | None = None,
    extra: Mapping[str, str] | None = None,
    base: Mapping[str, str] | None = None,
) -> dict[str, str]:
    """The environment for a tool: a few inherited variables, the credentials, ``extra``."""
    base = os.environ if base is None else base
    env = {name: base[name] for name in _INHERITED if name in base}
    for name, value in (config or {}).items():
        if name in CREDENTIAL_OPTIONS:
            env[name] = value
    env.update(extra or {})
    return env


class ProgressReader(Protocol):
    """Reads a tool's output as it comes; ``value`` is the latest progress (0..1) or None."""

    value: float | None

    def feed(self, text: str) -> float | None: ...


class ProgressParser:
    """Reads GDAL's ``-progress`` output (``0...10...20...`` ``100 - done.``) as 0..1."""

    _TICK = re.compile(r"(\d{1,3})(?=\.\.\.| - done)")

    def __init__(self) -> None:
        self._tail = ""
        self.value: float | None = None

    def feed(self, text: str) -> float | None:
        """Add output; returns the latest progress seen so far (or None)."""
        buffer = self._tail + text
        last_end = 0
        for match in self._TICK.finditer(buffer):
            number = int(match.group(1))
            if 0 <= number <= 100:
                self.value = number / 100
            last_end = match.end()
        # Keep a short tail: a tick may be split across two reads ("2" + "0...").
        self._tail = buffer[max(last_end, len(buffer) - 8) :]
        return self.value


@dataclass(frozen=True, slots=True)
class ToolResult:
    returncode: int
    stdout: str
    stderr: str


class ToolFailed(Exception):
    def __init__(self, tool: str, result: ToolResult) -> None:
        super().__init__(f"{tool} exited with {result.returncode}")
        self.tool = tool
        self.result = result


class ToolTimeout(Exception):
    def __init__(self, tool: str, seconds: float) -> None:
        super().__init__(f"{tool} ran longer than {seconds:.0f} s")
        self.tool = tool
        self.seconds = seconds


class ToolCancelled(Exception):
    """The job was cancelled while the tool ran; the tool was killed."""


def _drain(stream, sink: Callable[[str], None]) -> None:
    fd = stream.fileno()
    # A character of several bytes may come in two reads.
    decoder = codecs.getincrementaldecoder("utf-8")("replace")
    while True:
        chunk = os.read(fd, 4096)
        sink(decoder.decode(chunk, final=not chunk))
        if not chunk:
            break


def _kill(proc: subprocess.Popen[bytes]) -> None:
    try:
        os.killpg(proc.pid, signal.SIGKILL)
    except ProcessLookupError, PermissionError:
        proc.kill()
    proc.wait()


def run_tool(
    args: Sequence[str],
    *,
    env: Mapping[str, str],
    timeout: float,
    on_progress: Callable[[float], None] | None = None,
    should_stop: Callable[[], bool] | None = None,
    poll: float = 0.5,
    check: bool = True,
    parser: ProgressReader | None = None,
    progress_stream: Literal["stdout", "stderr"] = "stdout",
) -> ToolResult:
    """Run a tool, stream its output for progress, and enforce the timeout.

    ``should_stop`` is called about every ``poll`` seconds; when it returns True
    the tool is killed and :class:`ToolCancelled` raised. ``on_progress`` gets
    the latest progress value: GDAL's ``-progress`` on stdout by default, or
    what ``parser`` reads from ``progress_stream``. With ``check``, a non-zero
    exit raises :class:`ToolFailed`. A tool that prints more than ``STDOUT_LIMIT``
    is killed, which raises :class:`ToolFailed` as well.
    """
    tool = os.path.basename(args[0])
    parser = parser if parser is not None else ProgressParser()
    out: list[str] = []
    err: list[str] = []
    out_size, err_size = 0, 0
    lock = threading.Lock()

    def on_out(text: str) -> None:
        nonlocal out_size
        with lock:
            out_size += len(text)
            if out_size <= STDOUT_LIMIT:
                out.append(text)
            else:
                out.clear()
            if progress_stream == "stdout":
                parser.feed(text)

    def on_err(text: str) -> None:
        nonlocal err_size
        with lock:
            if progress_stream == "stderr":
                parser.feed(text)
            if err_size < STDERR_LIMIT:
                err.append(text[: STDERR_LIMIT - err_size])
                err_size += len(text)

    proc = subprocess.Popen(  # noqa: S603 (fixed tools, arguments built by the worker)
        list(args),
        stdin=subprocess.DEVNULL,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        env=dict(env),
        start_new_session=True,  # its own process group, killed as a whole
    )
    readers = [
        threading.Thread(target=_drain, args=(proc.stdout, on_out), daemon=True),
        threading.Thread(target=_drain, args=(proc.stderr, on_err), daemon=True),
    ]
    for reader in readers:
        reader.start()
    deadline = time.monotonic() + timeout
    last_reported: float | None = None
    try:
        while True:
            try:
                proc.wait(timeout=poll)
                break
            except subprocess.TimeoutExpired:
                pass
            if out_size > STDOUT_LIMIT:
                _kill(proc)
                break
            if time.monotonic() > deadline:
                _kill(proc)
                raise ToolTimeout(tool, timeout)
            if should_stop is not None and should_stop():
                _kill(proc)
                raise ToolCancelled(tool)
            with lock:
                value = parser.value
            if on_progress is not None and value is not None and value != last_reported:
                last_reported = value
                on_progress(value)
    except BaseException:
        if proc.poll() is None:
            _kill(proc)
        raise
    finally:
        for reader in readers:
            reader.join(timeout=5)
        for stream in (proc.stdout, proc.stderr):
            if stream is not None:
                stream.close()
    if out_size > STDOUT_LIMIT:
        log.warning("%s printed more than %d characters", tool, STDOUT_LIMIT)
        raise ToolFailed(tool, ToolResult(proc.returncode, "", OUTPUT_TOO_LARGE))
    result = ToolResult(proc.returncode, "".join(out), "".join(err))
    if on_progress is not None and parser.value is not None and parser.value != last_reported:
        on_progress(parser.value)
    if check and result.returncode != 0:
        log.warning("%s failed (%s): %s", tool, result.returncode, result.stderr.strip()[-2000:])
        raise ToolFailed(tool, result)
    return result
