"""The client of custom tools: against tools/karta_tool.py, and against a tool that lies."""

from __future__ import annotations

import contextlib
import json
import math
import os
import socket
import subprocess
import sys
import threading
import time
from collections.abc import Callable, Iterator
from dataclasses import replace
from pathlib import Path
from typing import Any
from urllib.parse import urlsplit
from urllib.request import ProxyHandler, build_opener

import pytest

from karta_worker import tool_client, tool_files
from karta_worker.job_run import Stopped
from karta_worker.tool_client import (
    BadManifest,
    Tool,
    ToolError,
    ToolReport,
    current_tool,
    max_bytes_from_env,
    read_tool,
    run_tool,
    tools_from_env,
)

ROOT = Path(__file__).resolve().parents[3]
FIXTURES = ROOT / "packages/schemas/tools/fixtures"
MANIFEST = json.loads((FIXTURES / "manifests.json").read_text(encoding="utf-8"))["manifest"]
PROTOCOL = json.loads((FIXTURES / "protocol.json").read_text(encoding="utf-8"))
PROCESS = json.loads((FIXTURES / "process.json").read_text(encoding="utf-8"))
GEOPACKAGE = b"SQLite format 3\0" + b"\1" * 3000
TIFF = b"II*\0" + b"\0" * 100
MB = 1024 * 1024


@pytest.fixture(autouse=True)
def fast(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(tool_client, "POLL_SECONDS", (0.02, 0.05))
    monkeypatch.setattr(tool_client, "WATCH_SECONDS", 0.02)
    monkeypatch.setattr(tool_client, "SILENT_SECONDS", 1.0)
    monkeypatch.setattr(tool_client, "ASK_SECONDS", 0.6)
    monkeypatch.setattr(tool_client, "MANIFEST_SECONDS", 0.3)


class Work:
    """A call of run_tool with the usual arguments."""

    def __init__(self, folder: Path) -> None:
        self.result = folder / "result.gpkg"
        self.areas = folder / "areas.gpkg"
        self.areas.write_bytes(GEOPACKAGE)
        self.grid = folder / "grid.tif"
        self.grid.write_bytes(TIFF)
        self.progress: list[float] = []

    def run(self, tool: Tool, label: str = "hello", **changes: Any) -> ToolReport:
        arguments: dict[str, Any] = {
            "stop": lambda: False,
            "remaining": lambda: 60.0,
            "progress": self.progress.append,
            "max_bytes": MB,
        }
        inputs = changes.pop("inputs", {"areas": self.areas})
        params = tool_client.check_params(tool.manifest, {"label": label})
        return run_tool(tool, params, inputs, self.result, **arguments | changes)

    def fails(self, tool: Tool, words: str, label: str = "hello", **changes: Any) -> ToolError:
        own_words = changes.pop("own_words", False)
        with pytest.raises(ToolError, match=words) as error:
            self.run(tool, label, **changes)
        assert '"Echo"' in str(error.value)
        assert (" It says: " in str(error.value)) == own_words
        return error.value


@pytest.fixture
def work(tmp_path: Path) -> Work:
    return Work(tmp_path)


def after(seconds: float) -> Callable[[], bool]:
    end = time.monotonic() + seconds
    return lambda: time.monotonic() > end


# --- Against karta_tool.py ----------------------------------------------------------------


class Echo:
    """tools/tests/echo_tool.py in a process of its own."""

    def __init__(self, folder: Path) -> None:
        self.folder = folder
        (folder / "tmp").mkdir()
        (folder / "trace").mkdir()
        with socket.socket() as probe:
            probe.bind(("127.0.0.1", 0))
            self.port = probe.getsockname()[1]
        self.start()

    def start(self) -> None:
        self.process = subprocess.Popen(  # noqa: S603
            [sys.executable, str(ROOT / "tools/tests/echo_tool.py")],
            env={
                "PATH": os.environ["PATH"],
                "PYTHONPATH": str(ROOT / "tools"),
                "PYTHONDONTWRITEBYTECODE": "1",
                "TMPDIR": str(self.folder / "tmp"),
                "ECHO_TRACE": str(self.folder / "trace"),
                "KARTA_TOOL_PORT": str(self.port),
                "KARTA_TOOL_MAX_BYTES": "200000",
            },
            stderr=subprocess.DEVNULL,
            stdout=subprocess.DEVNULL,
        )

    def stop(self) -> None:
        self.process.terminate()
        self.process.wait(20)

    def tool(self) -> Tool:
        end = time.monotonic() + 20
        while True:
            try:
                return read_tool("echo", f"http://127.0.0.1:{self.port}")
            except ToolError:
                assert time.monotonic() < end

    def files(self) -> list[Path]:
        return list((self.folder / "tmp").glob("karta-tool-*/run-*"))


@pytest.fixture
def echo(tmp_path: Path) -> Iterator[Echo]:
    echo = Echo(tmp_path)
    yield echo
    echo.stop()


def test_a_whole_run(echo: Echo, work: Work) -> None:
    tool = echo.tool()
    assert tool.manifest == MANIFEST
    report = work.run(tool, inputs={"areas": work.areas, "grid": work.grid})
    assert report == ToolReport({"label": "hello", "count": 2}, ["One note."])
    assert work.result.read_bytes().startswith(b"SQLite format 3\0")
    assert echo.files() == []


def test_a_failed_run_says_why_and_is_deleted(echo: Echo, work: Work) -> None:
    error = work.fails(
        echo.tool(), "failed. It says: The areas are empty.$", "fail", own_words=True
    )
    assert error.stopped is None
    assert echo.files() == []


def test_a_cancelled_run_is_deleted(echo: Echo, work: Work) -> None:
    tool = echo.tool()
    with pytest.raises(Stopped):
        work.run(tool, "hang", stop=lambda: 0.5 in work.progress)
    assert echo.files() == []
    pid = int((echo.folder / "trace" / "hang").read_text().split()[0])
    state = subprocess.run(["ps", "-o", "stat=", "-p", str(pid)], capture_output=True, text=True)  # noqa: S603, S607
    assert state.stdout.strip()[:1] in ("", "Z")


def test_a_run_whose_time_is_up_is_deleted(echo: Echo, work: Work) -> None:
    tool = echo.tool()
    late = after(0.7)
    work.fails(tool, "took too long", "hang", remaining=lambda: 0.0 if late() else 1.0)
    assert echo.files() == []

    class TooSlow(Exception):
        pass

    def remaining() -> float:
        raise TooSlow

    with pytest.raises(TooSlow):
        work.run(tool, remaining=remaining)
    assert echo.files() == []


def test_what_progress_raises_deletes_the_run(echo: Echo, work: Work) -> None:
    def progress(_: float) -> None:
        raise KeyError

    with pytest.raises(KeyError):
        work.run(echo.tool(), "hang", progress=progress)
    assert echo.files() == []


def test_a_busy_tool_is_waited_for(echo: Echo, tmp_path: Path) -> None:
    tool = echo.tool()
    works = []
    for name in ("one", "two", "three"):
        (tmp_path / name).mkdir()
        works.append(Work(tmp_path / name))
    threads = [threading.Thread(target=one.run, args=(tool,)) for one in works]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join(30)
    assert all(one.result.is_file() for one in works)
    assert echo.files() == []


def test_a_file_the_tool_finds_too_large(echo: Echo, work: Work) -> None:
    work.areas.write_bytes(GEOPACKAGE + b"\0" * 900_000)
    work.fails(echo.tool(), "larger than this tool takes", own_words=True)
    assert echo.files() == []


def test_a_tool_that_restarts_has_lost_the_run(echo: Echo, work: Work) -> None:
    tool = echo.tool()

    def progress(_: float) -> None:
        echo.process.kill()
        echo.process.wait()
        echo.start()

    work.fails(tool, "lost the run|doesn't answer", "hang", progress=progress)


@pytest.mark.parametrize("scenario", PROTOCOL["scenarios"], ids=lambda one: one["name"])
def test_protocol(echo: Echo, scenario: dict[str, Any], tmp_path: Path) -> None:
    """What the client reads, by the exchanges that both sides share."""
    line = tool_client._Line("echo", echo.tool().url)
    files = {name: tmp_path / name for name in ("geopackage", "geotiff", "text")}
    files["geopackage"].write_bytes(GEOPACKAGE)
    files["geotiff"].write_bytes(TIFF)
    files["text"].write_bytes(b"hello")

    def fits(found: Any, wanted: Any) -> bool:
        if isinstance(wanted, dict) and isinstance(found, dict):
            return found.keys() == wanted.keys() and all(
                fits(found[name], wanted[name]) for name in wanted
            )
        return wanted in ("*", found)

    def ask(asked: dict[str, Any]) -> tuple[int, Any]:
        with line.request(asked["method"], asked["path"], value=asked.get("json")) as response:
            if response.headers.get_content_type() == "application/geopackage+sqlite3":
                return response.status, response.read()
            answer = line.read(response)
            return answer.status, answer.body

    with tool_files.offered(line.own_address(), files) as links:
        known = {f"link to {name}": link for name, link in links.items()}
        for exchange in scenario["exchanges"]:
            if "file" in exchange["request"]:
                continue  # The client sends nothing but JSON.
            text = json.dumps(exchange["request"])
            for name, value in known.items():
                text = text.replace(f"{{{name}}}", value)
            asked = json.loads(text)
            status, body = ask(asked)
            while "until" in exchange and body["status"] in ("accepted", "running"):
                time.sleep(0.02)
                status, body = ask(asked)
            assert status == exchange["status"], (asked, body)
            match exchange["body"]:
                case "process":
                    assert tool_client.manifest_of(body) == MANIFEST
                case "geopackage":
                    assert body.startswith(b"SQLite format 3\0")
                case wanted:
                    assert fits(body, wanted), (asked, body)
                    known["id"] = body.get("jobID", known.get("id", ""))
                    if "result" in body:
                        known["result"] = urlsplit(body["result"]["href"]).path


# --- Against a tool that lies -------------------------------------------------------------


def fetch(url: str) -> Any:
    return build_opener(ProxyHandler({})).open(url, timeout=5)


Act = Callable[[socket.socket, bytes], None]
DONE = {"status": "successful", "progress": 100, "message": ""}
RESULTS = {
    "result": {"href": "/jobs/abc/results/result", "type": "application/geopackage+sqlite3"},
    "report": {"value": {"used": {}, "notes": []}},
}


def with_result(href: Any) -> dict[str, Any]:
    return {**RESULTS, "result": {"href": href}}


def says(status: int, body: Any = None, *headers: str) -> Act:
    content = (
        body if isinstance(body, bytes) else b"" if body is None else json.dumps(body).encode()
    )

    def act(connection: socket.socket, _: bytes) -> None:
        lines = [f"HTTP/1.1 {status} X", f"Content-Length: {len(content)}", *headers]
        connection.sendall("\r\n".join([*lines, "", ""]).encode() + content)

    return act


def raw(content: bytes, then: Callable[[socket.socket], None] | None = None) -> Act:
    def act(connection: socket.socket, _: bytes) -> None:
        connection.sendall(content)
        if then:
            then(connection)

    return act


def endless(content: bytes, pause: float = 0) -> Callable[[socket.socket], None]:
    def go(connection: socket.socket) -> None:
        end = time.monotonic() + 20
        while time.monotonic() < end:
            connection.sendall(content)
            time.sleep(pause)

    return go


def nothing(connection: socket.socket, _: bytes) -> None:
    """Hangs up without a word."""


def hang(connection: socket.socket, _: bytes) -> None:
    """Reads nothing and says nothing."""
    time.sleep(5)


class Liar:
    """Answers as a good tool would, unless ``lies`` has something else for the request. A
    list is one act for each time; the last one stays."""

    def __init__(self, **lies: Act | list[Act]) -> None:
        self.lies = {name: act if isinstance(act, list) else [act] for name, act in lies.items()}
        self.unread = [hang]
        """Acts that don't wait for the request's body."""
        self.asked: list[str] = []
        self.received: dict[str, bytes] = {}
        self.orders: list[Any] = []
        self.good: dict[str, Act] = {
            "process": says(200, PROCESS),
            "create": says(201, {"jobID": "abc", "status": "accepted", "type": "process"}),
            "state": says(200, DONE),
            "results": says(200, RESULTS),
            "result": says(200, GEOPACKAGE),
            "delete": says(200, {"jobID": "abc", "status": "dismissed", "type": "process"}),
        }
        self.server = socket.create_server(("127.0.0.1", 0))
        self.tool = Tool("echo", f"http://127.0.0.1:{self.server.getsockname()[1]}", MANIFEST, "")
        threading.Thread(target=self._serve, daemon=True).start()

    def _serve(self) -> None:
        with contextlib.suppress(OSError):
            while True:
                connection, _ = self.server.accept()
                threading.Thread(target=self._answer, args=(connection,), daemon=True).start()

    def _answer(self, connection: socket.socket) -> None:
        with connection, contextlib.suppress(OSError):
            head = b""
            while b"\r\n\r\n" not in head:
                if not (more := connection.recv(1)):
                    return
                head += more
            method, path, _ = head.decode().split(" ", 2)
            name = {
                "GET /processes/echo": "process",
                "POST /processes/echo/execution": "create",
                "GET /jobs/abc": "state",
                "GET /jobs/abc/results": "results",
                "GET /jobs/abc/results/result": "result",
                "DELETE /jobs/abc": "delete",
            }.get(f"{method} {path}", "process")  # by whatever name it is asked for
            self.asked.append(name)
            acts = self.lies.get(name, [self.good[name]])
            act = acts.pop(0) if len(acts) > 1 else acts[0]
            length = 0
            for line in head.decode().lower().splitlines():
                if line.startswith("content-length:"):
                    length = int(line.split(":")[1])
            body = b""
            if act not in self.unread:
                while len(body) < length and (more := connection.recv(65536)):
                    body += more
            if name == "create" and body:
                self.orders.append(json.loads(body))
                for one, value in self.orders[-1]["inputs"].items():
                    if act is self.good["create"] and isinstance(value, dict):
                        with fetch(value["href"]) as file:
                            self.received[one] = file.read()
            act(connection, body)

    def deleted(self) -> bool:
        return self.asked[-1] == "delete"


@pytest.fixture
def liar() -> Iterator[Callable[..., Liar]]:
    made: list[Liar] = []

    def make(**lies: Act | list[Act]) -> Liar:
        made.append(Liar(**lies))
        return made[-1]

    yield make
    for one in made:
        one.server.close()


OK = b"HTTP/1.1 200 OK\r\n"
CHUNKED = OK + b"Transfer-Encoding: chunked\r\n\r\n"


def test_what_the_client_sends(liar: Callable[..., Liar], work: Work) -> None:
    states = [says(200, {"status": "running", "progress": p}) for p in (20, 10, 700, "x", 60)]
    accepted = says(200, {"status": "accepted"})
    one = liar(state=[accepted, *states, says(200, DONE)])
    work.run(one.tool, inputs={"areas": work.areas, "grid": work.grid})
    (order,) = one.orders
    links = [order["inputs"].pop(name) for name in ("areas", "grid")]
    assert [link["type"] for link in links] == [
        "application/geopackage+sqlite3",
        "image/tiff; application=geotiff",
    ]
    assert order == {
        "inputs": {"label": "hello", "count": 2, "size": "small"},
        "outputs": {
            "result": {"transmissionMode": "reference"},
            "report": {"transmissionMode": "value"},
        },
        "response": "document",
    }
    # They work for this run only.
    for link in links:
        with pytest.raises(OSError):
            fetch(link["href"])
    assert one.received == {"areas": GEOPACKAGE, "grid": TIFF}
    assert work.result.read_bytes() == GEOPACKAGE
    assert work.progress == [0.2, 0.6]
    assert one.deleted()


@pytest.mark.parametrize(
    ("name", "act", "words"),
    [
        ("state", says(200, b'"' + b"x" * MB + b'"'), "too long"),
        ("state", says(200, b"[" * 200_000), "can't read"),
        ("state", says(200, b"{nonsense"), "can't read"),
        ("state", says(200, b"\xff\xfe"), "can't read"),
        ("state", says(200, b'{"status": NaN}'), "can't read"),
        ("state", says(200, []), "can't read"),
        ("state", says(200, {"status": ["successful"]}), "can't read"),
        ("state", says(200, {"status": "resting"}), "can't read"),
        ("state", says(500, {"detail": "Oh."}), "It says: Oh"),
        ("state", says(404, {"detail": "x"}), "lost the run"),
        ("state", says(200, {"status": "dismissed"}), "lost the run"),
        ("state", says(302, None, "Location: http://169.254.169.254/"), "another address"),
        ("state", nothing, "doesn't answer"),
        ("state", hang, "doesn't answer"),
        ("state", raw(b"\0\1\2 what?\r\n\r\n"), "doesn't answer"),
        ("state", raw(OK, endless(b"X-A: b\r\n")), "doesn't answer"),
        ("state", raw(b"", endless(b"HTTP/1.1 100 Continue\r\n\r\n")), "doesn't answer"),
        ("state", raw(OK + b"Content-Length: 5000\r\n\r\n", endless(b" ", 0.01)), "doesn't answer"),
        ("state", raw(b"", endless(b"H", 0.01)), "doesn't answer"),
        ("state", raw(OK + b"\r\n", endless(b" " * 10_000)), "too long"),
        ("result", says(307, None, "Location: http://localhost/"), "another address"),
        ("result", says(200, b"\0" * (MB + 1)), "over 1 MB"),
        ("result", raw(OK + b"\r\n", endless(b"\0" * 65536)), "over 1 MB"),
        ("result", raw(OK + b"Content-Length: 99999999999\r\n\r\n", endless(b"\0")), "over 1 MB"),
        ("result", raw(OK + b"Content-Length: 5000\r\n\r\nSQLite"), "broke off"),
        ("result", raw(OK + b"Transfer-Encoding: chunked\r\n\r\n9\r\nSQL"), "broke off"),
        ("result", raw(CHUNKED + b"-1\r\n", endless(b"\0" * 65536)), "broke off"),
        ("result", raw(CHUNKED + b"-5\r\n", endless(b"\0" * 65536)), "broke off"),
        ("state", raw(CHUNKED + b"-1\r\n", endless(b" " * 65536)), "doesn't answer"),
        ("result", hang, "doesn't answer"),
        ("result", says(410, {"detail": "Gone."}), "It says: Gone"),
        ("results", says(500, {"detail": "Oh."}), "It says: Oh"),
        ("results", hang, "doesn't answer"),
        ("results", says(200, []), "can't read"),
        ("results", says(200, {"result": {"value": "U1FM"}}), "can't read"),
        ("results", says(200, with_result("/a b")), "can't read"),
        ("results", says(200, with_result("http://169.254.169.254/x")), "another address"),
        ("results", says(200, with_result("http://127.0.0.1:1/x")), "another address"),
        ("results", says(200, with_result("//example.org/x")), "another address"),
        ("results", says(200, with_result("file:///etc/passwd")), "another address"),
        ("results", says(200, with_result("http://[/x")), "another address"),
    ],
)
def test_a_lie_fails_the_run_and_deletes_it(
    liar: Callable[..., Liar], work: Work, name: str, act: Act, words: str
) -> None:
    one = liar(**{name: act})
    began = time.monotonic()
    error = work.fails(one.tool, words, own_words="It says" in words)
    assert time.monotonic() - began < 8
    assert error.stopped is None
    assert one.deleted()


@pytest.mark.parametrize(
    ("act", "words"),
    [
        (says(400, {"detail": "Bad."}), "It says: Bad"),
        (says(400), "status 400"),
        (says(201, {"jobID": "../../api"}), "no usable id"),
        (says(201, {"jobID": 7}), "no usable id"),
        (says(201, ["x"]), "no usable id"),
        (says(303, None, "Location: /"), "another address"),
        (nothing, "doesn't answer"),
    ],
)
def test_a_run_that_never_began(
    liar: Callable[..., Liar], work: Work, act: Act, words: str
) -> None:
    one = liar(create=act)
    work.fails(one.tool, words, own_words="It says" in words)
    # Not twice: the first may hold a place.
    assert one.asked == ["create"]


def test_a_lost_answer_is_asked_for_again(liar: Callable[..., Liar], work: Work) -> None:
    one = liar(
        state=[nothing, says(200, DONE)],
        results=[nothing, says(200, RESULTS)],
        result=[raw(OK + b"Content-Length: 5000\r\n\r\nSQLite"), says(200, GEOPACKAGE)],
        delete=[nothing, says(404)],
    )
    work.run(one.tool)
    assert work.result.read_bytes() == GEOPACKAGE
    assert one.received == {"areas": GEOPACKAGE}
    assert [one.asked.count(name) for name in ("state", "results", "result", "delete")] == [2] * 4


def test_a_tool_that_stays_busy(
    liar: Callable[..., Liar], work: Work, monkeypatch: pytest.MonkeyPatch
) -> None:
    """The run gives its place among the worker's heavy tasks to somebody else."""
    monkeypatch.setattr(tool_client, "BUSY_SECONDS", 0.2, raising=False)
    one = liar(create=says(503, {"detail": "Busy."}))
    late = after(5)
    work.fails(
        one.tool,
        "is busy with other runs. Run the recipe again later.",
        remaining=lambda: 0.0 if late() else 1.0,
    )


def test_a_busy_tool(liar: Callable[..., Liar], work: Work) -> None:
    busy = says(503, {"detail": "Busy."}, "Retry-After: 99999999999999999999")
    soon = says(503, None, "Retry-After: soon")
    one = liar(create=[busy, says(503), soon, says(201, {"jobID": "abc"})])
    work.run(one.tool)
    assert one.asked.count("create") == 4
    one = liar(create=busy)
    with pytest.raises(Stopped):
        work.run(one.tool, stop=after(0.2))
    late = after(0.2)
    work.fails(one.tool, "was busy", remaining=lambda: 0.0 if late() else 1.0)


@pytest.mark.parametrize("name", ["state", "results", "result"])
def test_a_tool_that_hangs_does_not_hold_up_a_cancel(
    liar: Callable[..., Liar], work: Work, name: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(tool_client, "SILENT_SECONDS", 60.0)
    monkeypatch.setattr(tool_client, "ASK_SECONDS", 60.0)
    one = liar(**{name: hang})
    began = time.monotonic()
    with pytest.raises(Stopped):
        work.run(one.tool, stop=after(0.5))
    assert time.monotonic() - began < 2
    assert one.deleted()


def test_a_run_that_cannot_be_deleted_keeps_its_result(
    liar: Callable[..., Liar], work: Work
) -> None:
    for act in (nothing, hang, says(500), says(302), says(200, b"[" * 200_000)):
        work.run(liar(delete=act).tool)
        assert work.result.read_bytes() == GEOPACKAGE


def test_a_tool_that_is_away(work: Work) -> None:
    with socket.socket() as probe:
        probe.bind(("127.0.0.1", 0))
        url = f"http://127.0.0.1:{probe.getsockname()[1]}"
    work.fails(Tool("echo", url, MANIFEST, ""), "doesn't answer")
    with pytest.raises(Stopped):
        work.run(Tool("echo", url, MANIFEST, ""), stop=after(0.2))
    with pytest.raises(ToolError, match="doesn't answer"):
        read_tool("echo", "http://a..b")


def test_files_that_cannot_be_offered(liar: Callable[..., Liar], work: Work) -> None:
    one = liar()
    with pytest.raises(ToolError, match=r"Echo.*2\.9 KB.*1000 B\b.*KARTA_TOOL_MAX_BYTES"):
        work.run(one.tool, max_bytes=1000)
    assert work.fails(one.tool, "no longer fits", inputs={}).stopped == "tool_changed"
    more = {"areas": work.areas, "roads": work.areas}
    assert work.fails(one.tool, "no longer fits", inputs=more).stopped == "tool_changed"
    assert one.asked == []


def test_a_proxy_of_the_environment_is_ignored(
    liar: Callable[..., Liar], work: Work, monkeypatch: pytest.MonkeyPatch
) -> None:
    for name in ("http_proxy", "HTTP_PROXY", "ALL_PROXY"):
        monkeypatch.setenv(name, "http://127.0.0.1:1")
    work.run(liar().tool)


# --- What a tool says ---------------------------------------------------------------------


def test_a_message_is_cut_and_cleaned(liar: Callable[..., Liar], work: Work) -> None:
    nasty = "Bad\0 \x1b[31m\nnews \u202e\ud800<b>" + "x" * 9000
    one = liar(state=says(200, {"status": "failed", "message": nasty}))
    text = str(work.fails(one.tool, "failed", own_words=True))
    start, sentence = text.split(" It says: ")
    assert start == 'The tool "Echo" failed.'
    assert sentence.startswith("Bad [31m news <b>xxx")
    assert len(sentence) == 500
    for message in (None, 7, "", "\0"):
        one = liar(state=says(200, {"status": "failed", "message": message}))
        text = str(work.fails(one.tool, "failed"))
        assert text == 'The tool "Echo" failed and gave no reason.'
    # A title can't say where the tool's own words begin.
    title = "Echo\n It says:: secret"
    liar_with_title = replace(one.tool, manifest={**MANIFEST, "title": title})
    with pytest.raises(ToolError) as error:
        work.run(liar_with_title)
    assert str(error.value) == 'The tool "Echo It says secret" failed and gave no reason.'


def test_what_a_report_may_hold(liar: Callable[..., Liar], work: Work) -> None:
    used = {
        "text": "a\0b",
        "n\0ame": 1.5,
        "list": [1, None, "x", True],
        "nested": {"a": 1},
        "lists": [[1]],
        "large": "x" * 9000,
        "last": None,
    }
    notes = ["a\nb", 7, "", *"cdefg", "x"]
    body = json.dumps(RESULTS | {"report": {"value": {"used": used, "notes": notes}}})
    body = body.replace('"last"', '"infinite": 1e999, "last"')
    report = work.run(liar(results=says(200, body.encode())).tool)
    assert report.used == {"text": "ab", "name": 1.5, "list": [1, None, "x", True], "last": None}
    assert report.notes == ["a b", "c", "d", "e", "f"]
    for wrong in ([], None, "x", 7):
        for report in (wrong, {"value": wrong}, {"value": {"used": wrong, "notes": wrong}}):
            lie = says(200, RESULTS | {"report": report})
            assert work.run(liar(results=lie).tool) == ToolReport({}, [])


# --- The manifest and the settings --------------------------------------------------------


@pytest.mark.parametrize(
    ("act", "words"),
    [
        (says(200, {**PROCESS, "id": "impostor"}), "describes itself"),
        (says(200, {**PROCESS, "version": 2}), "describes itself"),
        (says(200, MANIFEST), "describes itself"),
        (says(200, {**PROCESS, "description": "x" * 100_000}), "describes itself"),
        (says(200, b" " * MB), "too long"),
        (says(200, b"[" * 100_000), "can't read"),
        (says(200, b'{"a":' * 400 + b"1" + b"}" * 400), "describes itself"),
        (says(200, b""), "describes itself"),
        (says(302, None, "Location: /"), "another address"),
        (says(500, {"detail": "x"}), "say what it does"),
        (says(404, {"error": "There is nothing here."}), "has another name itself"),
    ],
)
def test_a_wrong_manifest(liar: Callable[..., Liar], act: Act, words: str) -> None:
    url = liar(process=act).tool.url
    with pytest.raises(BadManifest, match=words) as error:
        read_tool("echo", url)
    assert '"echo"' in str(error.value)
    # Every publisher reads it: nothing of the tool's own, and not where it is.
    for word in ("impostor", "contract", "127.0.0.1", url.rsplit(":")[-1], "It says"):
        assert word not in str(error.value)


def test_a_manifest_is_cleaned_and_hashed(liar: Callable[..., Liar]) -> None:
    dirty = {**PROCESS, "title": "Ec\0ho\ud800"}
    first = read_tool("echo", liar(process=[nothing, says(200, dirty)]).tool.url)
    second = read_tool("echo", liar(process=says(200, dict(reversed(PROCESS.items())))).tool.url)
    assert first.manifest == MANIFEST
    assert first.manifest_hash == second.manifest_hash
    assert len(first.manifest_hash) == 64
    # Escapes make 60 KB of text longer.
    fields = [{"name": f"f{n}", "type": "text", "description": "é" * 1000} for n in range(30)]
    layer = PROCESS["outputs"]["result"]
    extras = {"karta-geometry": ["polygon"], "karta-fields": fields}
    parameters = [{"name": name, "value": value} for name, value in extras.items()]
    large_layer = {**layer, "additionalParameters": {"parameters": parameters}}
    large = {**PROCESS, "outputs": {**PROCESS["outputs"], "result": large_layer}}
    output = {"geometry": "polygon", "fields": fields}
    found = read_tool("echo", liar(process=says(200, large)).tool.url).manifest
    assert found == {**MANIFEST, "output": output}


def test_a_manifest_that_drips(liar: Callable[..., Liar]) -> None:
    began = time.monotonic()
    with pytest.raises(ToolError, match="doesn't answer") as error:
        read_tool("echo", liar(process=raw(OK, endless(b"a", 0.02))).tool.url)
    assert not isinstance(error.value, BadManifest)
    assert time.monotonic() - began < 3


def test_current_tool(liar: Callable[..., Liar]) -> None:
    one = liar()
    env = {"KARTA_TOOLS": f"echo={one.tool.url}"}
    assert current_tool("echo", env=env).manifest == MANIFEST
    for gone in ({}, {"KARTA_TOOLS": "other=http://other:8080"}):
        with pytest.raises(ToolError, match="no longer installed") as error:
            current_tool("echo", env=gone)
        assert error.value.stopped == "tool_gone"


def test_tools_from_env() -> None:
    assert tools_from_env({}) == tools_from_env({"KARTA_TOOLS": " , "}) == {}
    assert tools_from_env({"KARTA_TOOLS": "a=http://a:8080/, b-2 = http://[::1]:1 ,"}) == {
        "a": "http://a:8080",
        "b-2": "http://[::1]:1",
    }
    for wrong in (
        "a",
        "A=http://a",
        "a=https://a",
        "a=http://u:p@a",
        "a=http://a/x",
        "a=http://a?x",
        "a=http://a:99999",
        "a=http://a,a=http://b",
        "a=file:///etc/passwd",
    ):
        with pytest.raises(ValueError, match="KARTA_TOOLS"):
            tools_from_env({"KARTA_TOOLS": wrong})


def test_max_bytes_from_env() -> None:
    assert max_bytes_from_env({}) == 2 * 1024**3
    assert max_bytes_from_env({"KARTA_TOOL_MAX_BYTES": "5"}) == 5
    for wrong in ("0", "-1", "2GB", "٣", str(math.pi)):
        with pytest.raises(ValueError, match="KARTA_TOOL_MAX_BYTES"):
            max_bytes_from_env({"KARTA_TOOL_MAX_BYTES": wrong})
