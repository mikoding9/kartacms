"""Asks custom tools for their work (D-260, experimental).

A tool is a small HTTP service that the operator runs beside the worker, named in
``KARTA_TOOLS``. The protocol is OGC API - Processes 1.0 (D-266), with the additions in
``packages/schemas/tools/README.md``. A tool isn't trusted: its answers are counted and
timed, and whatever it says is text for people, never more. It fetches its files itself
(:mod:`karta_worker.tool_files`).

Every request has a connection of its own. While one waits for the tool, it asks once a
second whether the job goes on (:class:`_Socket`), so a tool that answers byte by byte, or
not at all, holds up neither a cancelled job nor one whose time is up.
"""

from __future__ import annotations

import contextlib
import hashlib
import http.client
import json
import logging
import os
import re
import socket
import time
from collections.abc import Callable, Iterator, Mapping
from dataclasses import dataclass
from pathlib import Path
from typing import Any
from urllib.parse import urljoin, urlsplit

from karta_worker import messages
from karta_worker.job_run import Stopped
from karta_worker.tool_files import offered
from karta_worker.tool_manifest import Wrong, check_manifest
from karta_worker.tool_manifest import check_params as _check_params
from karta_worker.tool_process import GEOPACKAGE, GEOTIFF, manifest_of

__all__ = [
    "BadManifest",
    "Tool",
    "ToolError",
    "ToolReport",
    "check_params",
    "current_tool",
    "max_bytes_from_env",
    "read_tool",
    "run_tool",
    "tools_from_env",
]

log = logging.getLogger(__name__)

TOOLS_ENV = "KARTA_TOOLS"
MAX_BYTES_ENV = "KARTA_TOOL_MAX_BYTES"
DEFAULT_MAX_BYTES = 2 * 1024**3

CONNECT_SECONDS = 10.0
ASK_SECONDS = 30.0
"""For one JSON answer, all of it."""
MANIFEST_SECONDS = 10.0
SILENT_SECONDS = 180.0
"""A tool that says nothing for so long has failed."""
BUSY_SECONDS = 120.0
"""How long a run waits for a place at a tool. It keeps one of the worker's few places for
heavy work meanwhile."""
POLL_SECONDS = (2.0, 10.0)
WATCH_SECONDS = 1.0
TRIES = 3

ANSWER_BYTES = 256 * 1024
"""The largest JSON answer: a manifest of 64 KB can take three times that as a process
description, with escapes."""
CHUNK = 1024 * 1024
SENTENCE_LENGTH = 500
USED_BYTES = 8 * 1024
NOTES = 5


@dataclass(frozen=True, slots=True)
class Tool:
    name: str
    url: str
    manifest: dict[str, Any]
    manifest_hash: str


@dataclass(frozen=True, slots=True)
class ToolReport:
    """What the tool says about its run; nothing here is checked."""

    used: dict[str, Any]
    notes: list[str]


class ToolError(Exception):
    """A failure with a message for people. ``stopped`` is for ``karta.recipes``."""

    def __init__(self, message: str, *, stopped: str | None = None) -> None:
        super().__init__(message)
        self.stopped = stopped


class BadManifest(ToolError):
    """The tool answers, but not with a manifest that Karta can use."""


class _Lost(Exception):
    """No whole answer came. ``sent`` is False when the tool can't have seen the request."""

    def __init__(self, why: object, *, sent: bool = True) -> None:
        super().__init__(str(why))
        self.sent = sent


class _Silent(Exception):
    """Not one byte moved for three minutes."""


# --- Settings -----------------------------------------------------------------------------


def tools_from_env(env: Mapping[str, str] | None = None) -> dict[str, str]:
    """``KARTA_TOOLS``, ``name=http://host:port`` with commas between: the URLs by name."""
    tools: dict[str, str] = {}
    for part in (os.environ if env is None else env).get(TOOLS_ENV, "").split(","):
        if not part.strip():
            continue
        name, _, url = (text.strip() for text in part.partition("="))
        if not re.fullmatch(r"[a-z][a-z0-9-]{0,62}", name):
            raise ValueError(f"{TOOLS_ENV} needs name=http://host:port, got {part.strip()!r}")
        if name in tools:
            raise ValueError(f"{TOOLS_ENV} names {name} twice")
        if not re.fullmatch(r"http://([A-Za-z0-9._-]+|\[[0-9A-Fa-f:.]+\])(:[0-9]{1,5})?/?", url):
            raise ValueError(f"{TOOLS_ENV} needs an address like http://host:port for {name}")
        try:
            urlsplit(url).port  # noqa: B018
        except ValueError as e:
            raise ValueError(f"{TOOLS_ENV}, the address of {name}: {e}") from e
        tools[name] = url.rstrip("/")
    return tools


def max_bytes_from_env(env: Mapping[str, str] | None = None) -> int:
    """``KARTA_TOOL_MAX_BYTES``: the largest file to a tool, and from one."""
    raw = (os.environ if env is None else env).get(MAX_BYTES_ENV, "").strip()
    if not raw:
        return DEFAULT_MAX_BYTES
    if not (raw.isascii() and raw.isdigit()) or int(raw) < 1:
        raise ValueError(f"{MAX_BYTES_ENV} must be a whole number from 1, got {raw!r}")
    return int(raw)


# --- What a tool says ---------------------------------------------------------------------


def _clean(text: str) -> str:
    """Without control characters, halves of a pair, and marks that turn the text around."""
    return "".join(c for c in text if c.isprintable() or c in "\n\t\u00a0\u200c\u200d")


def _plain(text: Any, longest: int = SENTENCE_LENGTH) -> str:
    """One line of text for people, or nothing if it isn't text."""
    if not isinstance(text, str):
        return ""
    line = " ".join(_clean(re.sub(r"\s", " ", text)).split())
    return line if len(line) <= longest else f"{line[: longest - 1]}…"


def _clean_all(value: Any) -> Any:
    if isinstance(value, str):
        return _clean(value)
    if isinstance(value, list):
        return [_clean_all(one) for one in value]
    if isinstance(value, dict):
        return {name: _clean_all(one) for name, one in value.items()}
    return value


def _title(manifest: Mapping[str, Any]) -> str:
    """The tool's name for people, which can't hold the words that :func:`_says` uses."""
    return re.sub("It says:+", "It says", _plain(manifest["title"], 200))


def _failed(tool: str, what: str) -> ToolError:
    return ToolError(f'The tool "{tool}" {what}.')


def _says(tool: str, sentence: Any, otherwise: str) -> ToolError:
    """A failure in the tool's own words, or ``otherwise`` in ours. karta-app cuts the text
    from " It says: " on for people who may not open every source, so a tool's words stand
    nowhere else in an error."""
    said = _plain(sentence)
    if not said:
        return _failed(tool, otherwise)
    return ToolError(f'The tool "{tool}" failed. It says: {said}')


def _silent(tool: str) -> ToolError:
    return ToolError(
        f'The tool "{tool}" doesn\'t answer. Try again later, or ask whoever runs this server '
        "to look at it."
    )


def _not_json(name: str) -> Any:
    raise ValueError(f"{name} isn't JSON")


def _report(state: dict[str, Any]) -> ToolReport:
    """``used`` and ``notes``, without what is over the protocol's limits."""

    def scalar(value: Any) -> bool:
        if isinstance(value, float):
            return value - value == 0  # not infinite: 1e999 is JSON
        return value is None or isinstance(value, str | int)

    used: dict[str, Any] = {}
    given = state.get("used")
    for name, value in given.items() if isinstance(given, dict) else ():
        if not (scalar(value) or (isinstance(value, list) and all(map(scalar, value)))):
            continue
        more = {**used, _plain(name): _clean_all(value)}
        if len(json.dumps(more, ensure_ascii=False).encode()) <= USED_BYTES:
            used = more
    notes = state.get("notes")
    lines = [_plain(note) for note in notes] if isinstance(notes, list) else []
    return ToolReport(used, [line for line in lines if line][:NOTES])


# --- Requests -----------------------------------------------------------------------------


class _Socket(socket.socket):
    """Asks ``check`` while it waits, and gives up on a tool that is too slow."""

    def __init__(
        self, plain: socket.socket, check: Callable[[], None], within: float | None
    ) -> None:
        super().__init__(plain.family, plain.type, plain.proto, plain.detach())
        self.settimeout(WATCH_SECONDS / 2)
        self._check = check
        self._end = None if within is None else time.monotonic() + within

    def _wait(self, act: Callable[[], int]) -> int:
        silent = time.monotonic() + SILENT_SECONDS
        while True:
            self._check()
            now = time.monotonic()
            if now > silent:
                raise _Silent
            if self._end is not None and now > self._end:
                raise _Lost("the answer took too long")
            try:
                return act()
            except TimeoutError:
                continue
            except OSError as e:
                raise _Lost(e) from e

    def recv_into(self, buffer: Any, nbytes: int = 0, flags: int = 0) -> int:
        return self._wait(lambda: socket.socket.recv_into(self, buffer, nbytes, flags))

    def sendall(self, data: Any, flags: int = 0) -> None:
        left = memoryview(data)

        def send() -> int:
            return socket.socket.send(self, left, flags)

        while left:
            left = left[self._wait(send) :]


class _Response(http.client.HTTPResponse):
    """Python takes a chunk of a size below 0 for all that comes, whatever limit we read with."""

    def _read_next_chunk_size(self) -> int:
        size = super()._read_next_chunk_size()
        if size < 0:
            raise http.client.IncompleteRead(b"")
        return size


@dataclass(frozen=True, slots=True)
class _Answer:
    status: int
    body: Any
    retry_after: str | None = None

    @property
    def error(self) -> Any:
        return self.body.get("detail") if isinstance(self.body, dict) else None


class _Line:
    """Requests to one tool."""

    def __init__(self, name: str, url: str, check: Callable[[], None] = lambda: None) -> None:
        self.name = name
        self.url = url
        parts = urlsplit(url)
        self._address = (parts.hostname or "", parts.port or 80)
        self._check = check
        self._checked = 0.0
        self.busy = False
        """Whether it waits for a place at the tool."""

    def check(self) -> None:
        """Raises when the job doesn't go on. Asked all the time, so it doesn't look each
        time."""
        now = time.monotonic()
        if now - self._checked >= WATCH_SECONDS:
            self._checked = now
            self._check()

    def pause(self, seconds: float) -> None:
        end = time.monotonic() + seconds
        while (left := end - time.monotonic()) > 0:
            self.check()
            time.sleep(min(left, WATCH_SECONDS / 2))
        self.check()

    def own_address(self) -> str:
        """From where this worker reaches the tool, so where the tool reaches the worker."""
        self.check()
        try:
            with socket.create_connection(self._address, CONNECT_SECONDS) as plain:
                return str(plain.getsockname()[0])
        except (OSError, UnicodeError) as e:
            raise _Lost(e, sent=False) from e

    @contextlib.contextmanager
    def request(
        self, method: str, path: str, *, value: Any = None, within: float | None = None
    ) -> Iterator[http.client.HTTPResponse]:
        """The answer to one request; its body isn't read yet. Follows no redirect and knows
        no proxy: ``http.client`` does neither."""
        self.check()
        try:
            plain = socket.create_connection(self._address, CONNECT_SECONDS)
        except (OSError, UnicodeError) as e:  # an impossible name is a UnicodeError
            raise _Lost(e, sent=False) from e
        connection = http.client.HTTPConnection(*self._address)
        connection.response_class = _Response
        connection.sock = _Socket(plain, self.check, within)
        try:
            with contextlib.closing(self._exchange(connection, method, path, value)) as got:
                yield got
        except http.client.HTTPException as e:
            raise _Lost(f"{type(e).__name__}: {e}") from e
        except _Silent as e:
            raise _silent(self.name) from e
        finally:
            connection.close()

    @staticmethod
    def _exchange(
        connection: http.client.HTTPConnection, method: str, path: str, value: Any
    ) -> http.client.HTTPResponse:
        body = None if value is None else json.dumps(value, allow_nan=False).encode()
        connection.putrequest(method, path, skip_accept_encoding=True)
        if body is not None:
            connection.putheader("Content-Type", "application/json")
        if method != "GET":
            connection.putheader("Content-Length", str(len(body or b"")))
        connection.putheader("Connection", "close")
        # A tool may refuse, and hang up, before it has read all. Its answer is there then.
        with contextlib.suppress(_Lost):
            connection.endheaders(body)
        return connection.getresponse()

    def read(self, response: http.client.HTTPResponse) -> _Answer:
        """The whole of a JSON answer, or of an error."""
        if 300 <= response.status < 400:
            raise _failed(self.name, "sends Karta to another address, which isn't allowed")
        raw = response.read(ANSWER_BYTES + 1)
        if len(raw) > ANSWER_BYTES:
            raise _failed(self.name, "gave an answer that is too long")
        if response.length:
            raise _Lost("the answer was cut off")
        body = None
        if raw:
            try:
                body = json.loads(raw.decode(), parse_constant=_not_json)
            except ValueError, RecursionError:
                if response.status < 300:
                    raise _failed(self.name, "gave an answer that Karta can't read") from None
        return _Answer(response.status, body, response.headers.get("Retry-After"))

    def ask(
        self, method: str, path: str, value: Any = None, *, within: float | None = None
    ) -> _Answer:
        with self.request(method, path, value=value, within=within or ASK_SECONDS) as response:
            return self.read(response)

    def insist(self, method: str, path: str) -> _Answer:
        """Asks until the tool answers, for at most three minutes."""
        return self.until_answered(lambda: self.ask(method, path))

    def until_answered[T](self, ask: Callable[[], T], *, repeat: bool = True) -> T:
        """Without ``repeat``, only until the tool has got the request."""
        end = time.monotonic() + SILENT_SECONDS
        while True:
            try:
                return ask()
            except _Lost as e:
                log.info("tool %s: %s", self.name, e)
                if time.monotonic() > end or (e.sent and not repeat):
                    raise _silent(self.name) from e
            self.pause(POLL_SECONDS[0])


# --- The manifest -------------------------------------------------------------------------


def read_tool(name: str, url: str) -> Tool:
    """Asks a tool for its process description, and checks the manifest that is in it, in half
    a minute at most.

    Its errors are shown to every publisher: why it failed is only in the log.
    """
    line = _Line(name, url)
    for left in reversed(range(TRIES)):
        try:
            answer = line.ask("GET", f"/processes/{name}", within=MANIFEST_SECONDS)
            break
        except _Lost as e:
            if not left:
                log.warning("tool %s at %s: %s", name, url, _plain(str(e)))
                raise _silent(name) from e
            time.sleep(WATCH_SECONDS)
        except ToolError as e:
            log.warning("%s", e)
            raise BadManifest(str(e)) from e
    if answer.status == 404:
        log.warning(
            "tool %s at %s has no process %s: is its name in KARTA_TOOLS the one in its "
            "manifest? A tool from before Karta 0.15.0 needs an update.",
            name,
            url,
            name,
        )
        raise BadManifest(
            f'The tool that runs as "{name}" has another name itself, or is too old for this '
            "version of Karta. Whoever runs this server has to correct the name or update the tool."
        )
    if answer.status != 200:
        log.warning("tool %s: status %s for its process description", name, answer.status)
        raise BadManifest(f'The tool "{name}" doesn\'t say what it does.')
    try:
        manifest = manifest_of(_clean_all(answer.body))
        check_manifest(manifest)
        if manifest["name"] != name:
            raise Wrong(f"it calls itself {manifest['name']}, and {TOOLS_ENV} calls it {name}")
        text = json.dumps(manifest, sort_keys=True, separators=(",", ":"), ensure_ascii=False)
    except (Wrong, RecursionError) as e:
        log.warning("the manifest of the tool %s is wrong: %s", name, _plain(str(e)))
        raise BadManifest(
            f"The tool \"{name}\" describes itself in a way that Karta can't use. The worker's "
            "log says what is wrong."
        ) from e
    return Tool(name, url, manifest, hashlib.sha256(text.encode()).hexdigest())


def current_tool(name: str, *, env: Mapping[str, str] | None = None) -> Tool:
    """The tool with the manifest it has now."""
    url = tools_from_env(env).get(name)
    if url is None:
        raise ToolError(
            f'The tool "{_plain(name, 63)}" is no longer installed here. Take the step out of '
            "the recipe, or ask whoever runs this server to install the tool again.",
            stopped="tool_gone",
        )
    return read_tool(name, url)


def _changed(manifest: Mapping[str, Any], why: str) -> ToolError:
    log.info("a recipe doesn't fit the tool %s: %s", manifest["name"], _plain(why))
    return ToolError(
        f'The recipe no longer fits the tool "{_title(manifest)}". Open the recipe and fill in '
        "this step again.",
        stopped="tool_changed",
    )


def check_params(manifest: dict[str, Any], params: Any) -> dict[str, Any]:
    """The parameters with the manifest's defaults."""
    try:
        return _check_params(manifest, params)
    except Wrong as e:
        raise _changed(manifest, str(e)) from e


# --- A run --------------------------------------------------------------------------------


def run_tool(
    tool: Tool,
    params: dict[str, Any],
    inputs: Mapping[str, Path],
    result: Path,
    *,
    stop: Callable[[], bool],
    remaining: Callable[[], float],
    progress: Callable[[float], None],
    max_bytes: int,
) -> ToolReport:
    """Offers the files, waits for the tool, and writes its answer to ``result``, unchecked.

    ``params`` come from :func:`check_params`. Raises :class:`ToolError`, ``Stopped`` once
    ``stop()`` is true, and what ``remaining`` raises when the time is up. However it ends,
    the run is deleted on the tool's side.
    """
    _check_inputs(tool, inputs, max_bytes)

    title = _title(tool.manifest)

    def check() -> None:
        if stop():
            raise Stopped
        try:
            if remaining() <= 0:
                raise _failed(title, "took too long and was stopped")
        except Exception as e:
            if line.busy:
                raise _failed(
                    title, "was busy with other work until the time was up. Try again later"
                ) from e
            raise

    line = _Line(title, tool.url, check)
    with offered(line.until_answered(line.own_address), inputs) as links:
        job = _create(line, tool, _order(tool, params, links))
        try:
            _wait(line, job, progress)
            address, report = _results(line, job)
            _fetch(line, address, result, max_bytes)
            return report
        finally:
            _delete(title, tool.url, job)


def _refused(line: _Line, answer: _Answer) -> ToolError:
    if answer.status == 404:
        return _failed(line.name, "lost the run. It may have been restarted")
    return _says(line.name, answer.error, f"refused the work (status {answer.status})")


def _check_inputs(tool: Tool, inputs: Mapping[str, Path], max_bytes: int) -> None:
    known = {one["name"]: one.get("required", True) for one in tool.manifest["inputs"]}
    for name in inputs:
        if name not in known:
            raise _changed(tool.manifest, f"there is no input {name}")
    for name, required in known.items():
        if required and name not in inputs:
            raise _changed(tool.manifest, f"the input {name} is missing")
    for path in inputs.values():
        size = path.stat().st_size
        if size > max_bytes:
            raise ToolError(
                f'A file for the tool "{_title(tool.manifest)}" is {messages.size_text(size)}, '
                f"and a tool gets at most {messages.size_text(max_bytes)}. Use less data, or "
                f"{messages.more_time(MAX_BYTES_ENV)}."
            )


def _order(tool: Tool, params: dict[str, Any], links: Mapping[str, str]) -> dict[str, Any]:
    kinds = {one["name"]: one["kind"] for one in tool.manifest["inputs"]}
    files = {
        name: {"href": link, "type": GEOTIFF if kinds[name] == "raster" else GEOPACKAGE}
        for name, link in links.items()
    }
    outputs = {
        "result": {"transmissionMode": "reference"},
        "report": {"transmissionMode": "value"},
    }
    return {"inputs": {**params, **files}, "outputs": outputs, "response": "document"}


def _create(line: _Line, tool: Tool, order: dict[str, Any]) -> str:
    """Starts a job as soon as the tool has a place for it; its path."""
    # The request itself isn't interrupted: a run whose id never arrived can't be deleted,
    # and holds its place until the tool drops it.
    whole = _Line(line.name, tool.url)
    path = f"/processes/{tool.name}/execution"
    end = time.monotonic() + BUSY_SECONDS
    while True:
        answer = line.until_answered(lambda: whole.ask("POST", path, order), repeat=False)
        if answer.status != 503:
            break
        if time.monotonic() > end:
            raise ToolError(
                f'The tool "{line.name}" is busy with other runs. Run the recipe again later.'
            )
        after = answer.retry_after or ""
        line.busy = True
        seconds = float(after) if re.fullmatch(r"[0-9]{1,4}", after, re.ASCII) else 0
        line.pause(min(max(seconds, POLL_SECONDS[0]), POLL_SECONDS[1]))
    line.busy = False
    if answer.status != 201:
        raise _refused(line, answer)
    job_id = answer.body.get("jobID") if isinstance(answer.body, dict) else None
    if not isinstance(job_id, str) or not re.fullmatch(r"[A-Za-z0-9_-]{1,128}", job_id):
        raise _failed(line.name, "gave its run no usable id")
    return f"/jobs/{job_id}"


def _wait(line: _Line, job: str, progress: Callable[[float], None]) -> None:
    """Until the job is done."""
    pause, longest = POLL_SECONDS
    reached = 0
    while True:
        line.pause(pause)
        answer = line.insist("GET", job)
        if answer.status != 200:
            raise _refused(line, answer)
        state = answer.body if isinstance(answer.body, dict) else {}
        match state.get("status"):
            case "successful":
                return
            case "failed":
                raise _says(line.name, state.get("message"), "failed and gave no reason")
            case "dismissed":
                raise _failed(line.name, "lost the run. It may have been restarted")
            case "accepted" | "running":
                pass
            case _:
                raise _failed(line.name, "gave an answer that Karta can't read")
        percent = state.get("progress")
        if isinstance(percent, int | float) and reached < percent <= 100:
            reached = percent
            progress(percent / 100)
        pause = min(pause * 1.5, longest)


def _results(line: _Line, job: str) -> tuple[str, ToolReport]:
    """Where the result is, on the tool, and what the tool reports."""
    answer = line.insist("GET", f"{job}/results")
    if answer.status != 200:
        raise _refused(line, answer)
    outputs = answer.body if isinstance(answer.body, dict) else {}
    result, report = outputs.get("result"), outputs.get("report")
    href = result.get("href") if isinstance(result, dict) else None
    if not isinstance(href, str) or not re.fullmatch(r"[!-~]{1,2000}", href):
        raise _failed(line.name, "gave an answer that Karta can't read")
    said = report.get("value") if isinstance(report, dict) else None
    return _own_path(line, job, href), _report(said if isinstance(said, dict) else {})


def _own_path(line: _Line, job: str, href: str) -> str:
    """The path of a link, which must lead to the tool itself."""
    try:
        there, here = urlsplit(urljoin(f"{line.url}{job}/results", href)), urlsplit(line.url)
        same = (there.scheme, there.hostname, there.port or 80, there.username) == (
            "http",
            here.hostname,
            here.port or 80,
            None,
        )
    except ValueError:
        same = False
    if not same:
        raise _failed(line.name, "sends Karta to another address, which isn't allowed")
    return (there.path or "/") + (f"?{there.query}" if there.query else "")


def _fetch(line: _Line, path: str, result: Path, max_bytes: int) -> None:
    for left in reversed(range(TRIES)):
        try:
            with line.request("GET", path) as response:
                if response.status != 200:
                    raise _refused(line, line.read(response))
                _write(line, response, result, max_bytes)
                return
        except _Lost as e:
            log.info("tool %s, result: %s", line.name, e)
            if not left:
                raise _failed(line.name, "broke off while it gave its result") from e
        line.pause(POLL_SECONDS[0])


def _write(line: _Line, response: http.client.HTTPResponse, result: Path, max_bytes: int) -> None:
    size = response.length or 0
    with result.open("wb") as file:
        while size <= max_bytes and (chunk := response.read(CHUNK)):
            file.write(chunk)
            # What came, or with what is still to come where the answer says it.
            size = max(size, file.tell())
    if size > max_bytes:
        result.unlink()
        raise _failed(
            line.name, f"made a result over {messages.size_text(max_bytes)}, the most it may give"
        )
    if response.length:
        raise _Lost("the result was cut off")


def _delete(name: str, url: str, job: str) -> None:
    """Also after a cancel, so it asks nobody whether the job goes on; best effort."""
    line = _Line(name, url)
    for _ in range(TRIES):
        try:
            answer = line.ask("DELETE", job, within=MANIFEST_SECONDS * 1.5)
        except (_Lost, ToolError) as e:
            why: object = e
            time.sleep(WATCH_SECONDS)
        else:
            if answer.status in (200, 204, 404, 410):
                return
            why = f"status {answer.status}"
    log.warning("tool %s: a run could not be deleted (%s); the tool drops it", name, why)
