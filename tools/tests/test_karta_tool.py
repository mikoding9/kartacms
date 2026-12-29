"""The protocol of custom tools, against a real server of its own process."""

import contextlib
import copy
import http.client
import json
import os
import re
import signal
import socket
import sqlite3
import subprocess
import sys
import threading
import time
from collections.abc import Iterator
from pathlib import Path
from typing import Any

import echo_tool
import pytest

import karta_tool

FIXTURES = echo_tool.FIXTURES
MANIFEST = echo_tool.MANIFEST
MANIFESTS = json.loads((FIXTURES / "manifests.json").read_text(encoding="utf-8"))
PARAMS = json.loads((FIXTURES / "params.json").read_text(encoding="utf-8"))
PROTOCOL = json.loads((FIXTURES / "protocol.json").read_text(encoding="utf-8"))
SCRIPT = Path(echo_tool.__file__)
TIFF = b"II*\0" + b"\0" * 100
MAX_BYTES = 200_000


def environment(folder: Path, **settings: Any) -> dict[str, str]:
    return {
        "PATH": os.environ["PATH"],
        "PYTHONPATH": str(SCRIPT.parents[1]),
        "TMPDIR": str(folder / "tmp"),
        "ECHO_TRACE": str(folder / "trace"),
        "KARTA_TOOL_MAX_BYTES": str(MAX_BYTES),
        **{name: str(value) for name, value in settings.items()},
    }


class Tool:
    def __init__(self, folder: Path, **settings: Any) -> None:
        self.folder = folder
        (folder / "tmp").mkdir(exist_ok=True)
        (folder / "trace").mkdir(exist_ok=True)
        geopackage = folder / "areas.gpkg"
        echo_tool.geopackage(geopackage)
        self.areas = geopackage.read_bytes()
        with socket.socket() as probe:
            probe.bind(("127.0.0.1", 0))
            self.port = probe.getsockname()[1]
        self.log = open(folder / "log", "a+")
        self.process = subprocess.Popen(  # noqa: S603
            [sys.executable, str(SCRIPT)],
            env=environment(folder, KARTA_TOOL_PORT=self.port, **settings),
            stdout=self.log,
            stderr=self.log,
        )
        self.ask = karta_tool._Client(self.port)
        wait_for(self.answers)

    def answers(self) -> bool:
        with contextlib.suppress(OSError):
            return self.ask("GET", "/manifest")[0] == 200
        return False

    def create(self, label: str) -> str:
        status, body = self.ask("POST", "/runs", {"params": {"label": label}, "inputs": ["areas"]})
        assert status == 201, body
        return f"/runs/{body['id']}"

    def started(self, label: str) -> str:
        run = self.create(label)
        assert self.ask("PUT", f"{run}/inputs/areas", self.areas)[0] == 204
        assert self.ask("POST", f"{run}/start")[0] == 202
        return run

    def finished(self, run: str) -> dict[str, Any]:
        wait_for(lambda: self.ask("GET", run)[1]["state"] != "running")
        return self.ask("GET", run)[1]

    def trace(self, name: str) -> str:
        path = self.folder / "trace" / name
        wait_for(lambda: path.exists() and path.read_text())
        return path.read_text()

    def files(self) -> list[Path]:
        """What the runs have on the disk."""
        return list((self.folder / "tmp").glob("karta-tool-*/run-*"))

    def raw(self, request: bytes, wait: float = 5) -> bytes:
        with socket.create_connection(("127.0.0.1", self.port), timeout=wait) as connection:
            connection.sendall(request)
            answer = b""
            with contextlib.suppress(OSError):
                while chunk := connection.recv(65536):
                    answer += chunk
            return answer

    def stop(self) -> None:
        self.process.send_signal(signal.SIGTERM)
        self.process.wait(20)
        self.log.close()


def wait_for(done: Any, seconds: float = 20) -> None:
    end = time.monotonic() + seconds
    while not done():
        assert time.monotonic() < end, "waited too long"
        time.sleep(0.02)


def alive(pid: int) -> bool:
    # A process that is dead but not collected yet is a zombie, and does nothing.
    state = subprocess.run(["ps", "-o", "stat=", "-p", str(pid)], capture_output=True, text=True)  # noqa: S603, S607
    return bool(state.stdout.strip()) and not state.stdout.strip().startswith("Z")


@pytest.fixture
def tool(tmp_path: Path) -> Iterator[Tool]:
    tool = Tool(tmp_path)
    yield tool
    tool.stop()


@pytest.fixture
def two(tmp_path: Path) -> Iterator[Tool]:
    tool = Tool(tmp_path, KARTA_TOOL_RUNS=2)
    yield tool
    tool.stop()


# --- The fixtures both sides share --------------------------------------------------------


def changed(manifest: Any, case: dict[str, Any]) -> Any:
    manifest = copy.deepcopy(manifest)

    def holder(path: str) -> tuple[Any, Any]:
        *steps, last = path.split("/")
        at = manifest
        for step in steps:
            at = at[int(step)] if isinstance(at, list) else at[step]
        return at, int(last) if isinstance(at, list) else last

    for path, value in case.get("set", {}).items():
        at, key = holder(path)
        at[key] = value
    for path in case.get("remove", []):
        at, key = holder(path)
        del at[key]
    return manifest


@pytest.mark.parametrize("case", MANIFESTS["cases"], ids=lambda case: case["name"])
def test_manifest(case: dict[str, Any]) -> None:
    manifest = changed(MANIFEST, case)
    if case["valid"]:
        karta_tool.check_manifest(manifest)
    else:
        with pytest.raises(karta_tool.Wrong):
            karta_tool.check_manifest(manifest)


@pytest.mark.parametrize("case", MANIFESTS["cases"], ids=lambda case: case["name"])
def test_the_json_schema_agrees(case: dict[str, Any]) -> None:
    jsonschema = pytest.importorskip("jsonschema")
    schema = json.loads((FIXTURES.parent / "tool_manifest.schema.json").read_text())
    validator = jsonschema.Draft202012Validator(schema)
    validator.check_schema(schema)
    refused = not validator.is_valid(changed(MANIFEST, case))
    assert refused == (case.get("rule") == "schema")


@pytest.mark.parametrize("case", PARAMS["cases"], ids=lambda case: case["name"])
def test_params(case: dict[str, Any]) -> None:
    if case["valid"]:
        assert karta_tool.check_params(MANIFEST, case["params"]) == case["becomes"]
    else:
        with pytest.raises(karta_tool.Wrong):
            karta_tool.check_params(MANIFEST, case["params"])


@pytest.mark.parametrize("scenario", PROTOCOL["scenarios"], ids=lambda one: one["name"])
def test_protocol(tool: Tool, scenario: dict[str, Any]) -> None:
    run_id = ""
    files = {"geopackage": tool.areas, "geotiff": TIFF, "text": b"hello"}
    for exchange in scenario["exchanges"]:
        request = exchange["request"]
        path = request["path"].replace("{id}", run_id)
        body = request.get("json") or files.get(request.get("file"))
        status, answer = tool.ask(request["method"], path, body)
        while "until" in exchange and answer.get("state") == "running":
            time.sleep(0.02)
            status, answer = tool.ask(request["method"], path, body)
        where = f"{request['method']} {request['path']}: {answer!r}"
        assert status == exchange["status"], where
        match exchange["body"]:
            case "*":
                pass
            case None:
                assert answer == b"", where
            case "manifest":
                assert answer == MANIFEST
            case "geopackage":
                assert answer.startswith(b"SQLite format 3\0")
            case wanted:
                assert answer.keys() == wanted.keys(), where
                for name, value in wanted.items():
                    assert value in ("*", answer[name]), where
        if status == 201:
            run_id = answer["id"]
    assert tool.files() == []


def test_more_wrong_manifests() -> None:
    for manifest in (
        None,
        [],
        {**MANIFEST, "name": "echo\n"},
        {**MANIFEST, "title": float("nan")},
        {**MANIFEST, "params": {**MANIFEST["params"], "required": [["label"]]}},
        {**MANIFEST, "params": {**MANIFEST["params"], "properties": {"a": None}}},
    ):
        with pytest.raises(karta_tool.Wrong):
            karta_tool.check_manifest(manifest)
    fields = [
        {"name": f"f{n}", "type": "text", "description": "é" * 2000} for n in range(40)
    ]  # Every member is allowed, but not together.
    with pytest.raises(karta_tool.Wrong, match="64 KB"):
        karta_tool.check_manifest({**MANIFEST, "output": {"geometry": "point", "fields": fields}})


# --- Hostile and broken clients -----------------------------------------------------------


@pytest.mark.parametrize(
    "path",
    [
        "/runs/../../etc/passwd",
        "/runs/%2e%2e/result",
        "//etc/passwd",
        "/runs//result",
        "/runs/x/inputs/areas/../../..",
        "/manifest/",
        "/manifest?x=1",
        "http://example.org/manifest",
        "*",
        "/" + "a" * 5000,
    ],
)
def test_paths_reach_nothing(tool: Tool, path: str) -> None:
    for method in ("GET", "PUT", "POST", "DELETE"):
        assert tool.ask(method, path, b"x" if method == "PUT" else None)[0] in (404, 405)


def test_an_input_is_named_by_the_manifest_only(tool: Tool) -> None:
    run = tool.create("a")
    for name in ("..", "%2e%2e", "areas%00", "areas.gpkg", "AREAS", ""):
        assert tool.ask("PUT", f"{run}/inputs/{name}", tool.areas)[0] == 404
    assert [path.name for folder in tool.files() for path in folder.iterdir()] == []


@pytest.mark.parametrize(
    ("request_", "status"),
    [
        (b"nonsense\r\n\r\n", b"400"),
        (b"\x16\x03\x01\x02\x00\x01\x00\x01\xfc\x03\x03\r\n\r\n", b"400"),
        (b"BREW /manifest HTTP/1.1\r\n\r\n", b"501"),
        (b"GET /" + b"a" * 70_000 + b" HTTP/1.1\r\n\r\n", b"414"),
        (b"GET /manifest HTTP/1.1\r\n" + b"a: b\r\n" * 200 + b"\r\n", b"431"),
        (b"POST /runs HTTP/1.1\r\nTransfer-Encoding: chunked\r\n\r\n0\r\n\r\n", b"411"),
        (b"POST /runs HTTP/1.1\r\nContent-Type: application/json\r\n\r\n{}", b"411"),
        (b"POST /runs HTTP/1.1\r\nContent-Length: -1\r\n\r\n", b"400"),
        (b"POST /runs HTTP/1.1\r\nContent-Length: 1_0\r\n\r\n", b"400"),
        (b"POST /runs HTTP/1.1\r\nContent-Length: 2\r\nContent-Length: 3\r\n\r\n{}", b"400"),
        (
            b"POST /runs HTTP/1.1\r\nContent-Type: application/json\r\n"
            b"Content-Length: 999999999\r\n\r\n",
            b"413",
        ),
    ],
)
def test_broken_requests(tool: Tool, request_: bytes, status: bytes) -> None:
    assert tool.raw(request_).split(b" ")[1] == status
    assert tool.answers()


@pytest.mark.parametrize(
    "body",
    [
        b"",
        b"{",
        b"\xff\xfe",
        b"[" * 100_000,
        b"9" * 10_000,
        b"null",
        b'{"params": {"label": "a", "share": NaN}, "inputs": ["areas"]}',
        b'{"params": {"label": "a", "share": 1e999}, "inputs": ["areas"]}',
        b'{"params": {"label": "a"}, "inputs": "areas"}',
        b'{"params": {"label": "a"}, "inputs": [["areas"]]}',
        b'{"params": {"\\ud800": 1}, "inputs": ["areas"]}',
        b'{"params": {"label": "a"}, "inputs": ["areas"], "more": 1}',
    ],
)
def test_broken_bodies(tool: Tool, body: bytes) -> None:
    status, answer = tool.ask("POST", "/runs", body, {"Content-Type": "application/json"})
    assert (status, list(answer)) == (400, ["error"])
    assert tool.files() == []


def test_a_web_page_cannot_start_a_run(tool: Tool) -> None:
    body = json.dumps({"params": {"label": "a"}, "inputs": ["areas"]}).encode()
    assert tool.ask("POST", "/runs", body, {"Content-Type": "text/plain"})[0] == 415


def test_a_second_request_in_one_connection_is_not_read(tool: Tool) -> None:
    answer = tool.raw(
        b"POST /runs HTTP/1.1\r\nContent-Length: 0\r\n\r\nGET /manifest HTTP/1.1\r\n\r\n"
    )
    assert answer.count(b"HTTP/1.1") == 1


def test_a_file_that_is_too_large(tool: Tool) -> None:
    run = tool.create("a")
    head = f"PUT {run}/inputs/areas HTTP/1.1\r\nContent-Length: {MAX_BYTES + 1}\r\n\r\n"
    assert tool.raw(head.encode()).split(b" ")[1] == b"413"
    assert tool.ask("POST", f"{run}/start")[0] == 409


def test_a_client_that_goes_away_while_sending(tool: Tool) -> None:
    run = tool.create("a")
    head = f"PUT {run}/inputs/areas HTTP/1.1\r\nContent-Length: 100000\r\n\r\n".encode()
    with socket.create_connection(("127.0.0.1", tool.port)) as connection:
        connection.sendall(head + tool.areas[:5000])
        # The folder is empty before the file arrives, too.
        wait_for(lambda: list(tool.files()[0].iterdir()))
    wait_for(lambda: not list(tool.files()[0].iterdir()))
    assert tool.ask("POST", f"{run}/start")[0] == 409
    # The file goes a moment before the input is free again.
    wait_for(lambda: tool.ask("PUT", f"{run}/inputs/areas", tool.areas)[0] == 204)
    assert tool.ask("POST", f"{run}/start")[0] == 202


def test_a_run_deleted_while_a_file_arrives(tool: Tool) -> None:
    run = tool.create("a")
    head = f"PUT {run}/inputs/areas HTTP/1.1\r\nContent-Length: 100000\r\n\r\n".encode()
    with socket.create_connection(("127.0.0.1", tool.port), timeout=10) as connection:
        connection.sendall(head + tool.areas[:5000])
        wait_for(lambda: list(tool.files()[0].iterdir()))
        assert tool.ask("PUT", f"{run}/inputs/areas", tool.areas)[0] == 409
        assert tool.ask("POST", f"{run}/start")[0] == 409
        assert tool.ask("DELETE", run)[0] == 204
        connection.sendall(b"x" * 1000)
        assert connection.recv(100).split(b" ")[1] == b"404"
    assert tool.files() == []


def test_silent_connections_do_not_stop_the_tool(tool: Tool) -> None:
    silent = [socket.create_connection(("127.0.0.1", tool.port)) for _ in range(20)]
    try:
        assert tool.answers()
        silent += [socket.create_connection(("127.0.0.1", tool.port)) for _ in range(60)]
        time.sleep(0.2)
    finally:
        for connection in silent:
            connection.close()
    wait_for(tool.answers)


def test_ids_cannot_be_guessed_and_are_not_paths(two: Tool) -> None:
    runs = [two.create("a"), two.create("a")]
    assert all(re.fullmatch("/runs/[0-9a-f]{32}", run) for run in runs)
    names = str(two.files())
    assert not any(run.rsplit("/", 1)[1] in names for run in runs)


# --- Jobs ---------------------------------------------------------------------------------


@pytest.mark.parametrize(
    ("label", "message"),
    [
        ("killed", "The tool was stopped from outside. It may have run out of memory."),
        ("exit", "The tool stopped without a result (exit code 3)."),
        ("bug", "The tool failed on an unexpected error (KeyError)."),
        ("memory", "The tool ran out of memory."),
        ("nothing", "This tool has a mistake: the tool wrote no result."),
        ("not a file", "the result isn't a GeoPackage"),
        ("two layers", "the result has 2 layers, not one"),
        ("wrong system", "the result is in EPSG:3857, not in WGS 84"),
        ("wrong type", "the field doubled is TEXT, not number"),
        ("nested", "job.used must be flat"),
        ("large", "The result is larger than 200000 bytes."),
    ],
)
def test_a_job_that_goes_wrong(tool: Tool, label: str, message: str) -> None:
    run = tool.started(label)
    status = tool.finished(run)
    assert status["state"] == "failed"
    assert message in status["message"]
    assert "secret" not in status["message"]
    # Nothing of it stays but the answer, and the tool goes on.
    assert not list(tool.files()[0].glob("*.gpkg"))
    assert tool.ask("DELETE", run)[0] == 204
    assert tool.finished(tool.started("next"))["state"] == "done"


@pytest.mark.parametrize("label", ["thread", "chatty"])
def test_a_job_with_bad_habits_still_ends(tool: Tool, label: str) -> None:
    assert tool.finished(tool.started(label))["state"] == "done"


@pytest.mark.parametrize("label", ["hang", "family"])
def test_cancelling_kills_everything_and_clears_the_files(tool: Tool, label: str) -> None:
    run = tool.started(label)
    pid, folder = tool.trace(label).split(" ", 1)
    pids = [int(pid)] + ([int(tool.trace("child"))] if label == "family" else [])
    assert all(map(alive, pids))
    assert Path(folder).is_dir()
    assert tool.ask("DELETE", run)[0] == 204
    assert not Path(folder).exists()
    assert tool.files() == []
    wait_for(lambda: not any(map(alive, pids)))
    assert tool.finished(tool.started("next"))["state"] == "done"


def test_programs_left_behind_are_killed(tool: Tool) -> None:
    assert tool.finished(tool.started("orphan"))["state"] == "done"
    wait_for(lambda: not alive(int(tool.trace("child"))))


def test_two_runs_at_once(two: Tool) -> None:
    hanging, other = two.started("hang"), two.started("b")
    body = {"params": {"label": "c"}, "inputs": ["areas"]}
    assert two.ask("POST", "/runs", body)[0] == 503
    assert two.finished(other)["used"]["label"] == "b"
    # A run that is done holds its place until it is deleted.
    assert two.ask("POST", "/runs", body)[0] == 503
    assert two.ask("GET", hanging)[1]["state"] == "running"
    assert two.ask("DELETE", hanging)[0] == 204
    assert two.ask("GET", f"{other}/result")[1].startswith(b"SQLite")
    assert two.ask("DELETE", other)[0] == 204
    assert two.files() == []


def test_many_clients_get_no_more_places_than_there_are(two: Tool) -> None:
    statuses: list[int] = []
    body = {"params": {"label": "a"}, "inputs": ["areas"]}
    threads = [
        threading.Thread(target=lambda: statuses.append(two.ask("POST", "/runs", body)[0]))
        for _ in range(12)
    ]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join()
    assert sorted(statuses) == [201] * 2 + [503] * 10


def test_a_forgotten_run_is_deleted(tmp_path: Path) -> None:
    tool = Tool(tmp_path, KARTA_TOOL_IDLE_SECONDS=1)
    try:
        run = tool.started("hang")
        pid = int(tool.trace("hang").split(" ")[0])
        for _ in range(8):  # Longer than it waits: a run that is asked about stays.
            time.sleep(0.25)
            assert tool.ask("GET", run)[0] == 200
        wait_for(lambda: not tool.files())
        assert not alive(pid)
        assert tool.ask("GET", run)[0] == 404
    finally:
        tool.stop()


def test_stopping_the_tool_stops_its_jobs(tool: Tool) -> None:
    tool.started("hang")
    pid = int(tool.trace("hang").split(" ")[0])
    tool.process.send_signal(signal.SIGTERM)
    assert tool.process.wait(20) == 0
    assert not alive(pid)
    assert list((tool.folder / "tmp").iterdir()) == []


def test_the_tool_stops_while_requests_come_in(tmp_path: Path) -> None:
    for _ in range(10):
        tool = Tool(tmp_path)
        done = threading.Event()

        def ask(tool: Tool = tool, done: threading.Event = done) -> None:
            while not done.is_set():
                tool.answers()

        threads = [threading.Thread(target=ask) for _ in range(4)]
        for thread in threads:
            thread.start()
        try:
            time.sleep(0.05)
            tool.process.send_signal(signal.SIGTERM)
            assert tool.process.wait(20) == 0
        finally:
            done.set()
            for thread in threads:
                thread.join()
            tool.stop()


def test_a_tool_that_was_killed_leaves_no_job_and_the_next_one_clears_up(tmp_path: Path) -> None:
    first = Tool(tmp_path)
    first.started("hang")
    pid = int(first.trace("hang").split(" ")[0])
    first.process.kill()
    first.process.wait()
    wait_for(lambda: not alive(pid))
    assert first.files()
    second = Tool(tmp_path)
    try:
        assert second.files() == []
    finally:
        second.stop()
    assert list((tmp_path / "tmp").iterdir()) == []


def test_the_image_is_in_the_manifest(tmp_path: Path) -> None:
    tool = Tool(tmp_path, KARTA_TOOL_IMAGE="example.org/echo@sha256:0")
    try:
        assert tool.ask("GET", "/manifest")[1]["image"] == "example.org/echo@sha256:0"
    finally:
        tool.stop()


# --- The command line ---------------------------------------------------------------------


@pytest.fixture
def command(tmp_path: Path) -> Any:
    (tmp_path / "tmp").mkdir()
    (tmp_path / "trace").mkdir()
    echo_tool.geopackage(tmp_path / "areas.gpkg")

    def command(*arguments: str, params: Any = None) -> subprocess.CompletedProcess[str]:
        if params is not None:
            (tmp_path / "p.json").write_text(json.dumps(params))
            arguments += ("--params", "p.json")
        done = subprocess.run(  # noqa: S603
            [sys.executable, str(SCRIPT), *arguments],
            cwd=tmp_path,
            env=environment(tmp_path),
            capture_output=True,
            text=True,
            timeout=60,
        )
        assert list((tmp_path / "tmp").iterdir()) == []
        return done

    return command


def test_run(command: Any, tmp_path: Path) -> None:
    arguments = ("run", "--input", "areas=areas.gpkg", "--out", "r.gpkg")
    done = command(*arguments, params={"label": "a"})
    assert done.returncode == 0, done.stderr
    assert json.loads(done.stdout) == {"used": {"label": "a", "count": 2}, "notes": ["One note."]}
    assert (tmp_path / "r.gpkg").read_bytes().startswith(b"SQLite")
    again = command(*arguments, params={"label": "a"})
    assert (again.returncode, again.stderr) == (2, "r.gpkg exists; --overwrite replaces it.\n")
    assert command(*arguments, "--overwrite", params={"label": "a"}).returncode == 0


def test_run_that_fails(command: Any, tmp_path: Path) -> None:
    arguments = ("run", "--input", "areas=areas.gpkg", "--out", "r.gpkg")
    failed = command(*arguments, params={"label": "fail"})
    assert failed.returncode == 1
    assert "The areas are empty." in failed.stderr
    wrong = command(*arguments, params={"label": ""})
    assert (wrong.returncode, "label must be" in wrong.stderr) == (2, True)
    missing = command("run", "--input", "areas=no.gpkg", "--out", "r.gpkg", params={"label": "a"})
    assert (missing.returncode, missing.stderr) == (2, "there is no file no.gpkg.\n")
    assert not (tmp_path / "r.gpkg").exists()


def test_check(command: Any) -> None:
    done = command("check")
    assert done.returncode == 0, done.stdout
    assert "ok      the protocol" in done.stdout
    assert "not done: a whole run" in done.stdout
    whole = command("check", "--input", "areas=areas.gpkg", params={"label": "a"})
    assert (whole.returncode, "ok      a whole run" in whole.stdout) == (0, True)
    broken = command("check", "--input", "areas=areas.gpkg", params={"label": "nothing"})
    assert (broken.returncode, "wrote no result" in broken.stdout) == (1, True)


def test_a_field_that_became_the_numbers_of_the_rows(command: Any, tmp_path: Path) -> None:
    areas = tmp_path / "areas.gpkg"
    with contextlib.closing(sqlite3.connect(areas)) as db:
        db.executescript("""
            ALTER TABLE layer0 RENAME COLUMN fid TO karta_fid;
            ALTER TABLE layer0 ADD COLUMN FID INTEGER;
        """)
    broken = command("check", "--input", "areas=areas.gpkg", params={"label": "a"})
    assert broken.returncode == 1
    assert "the field fid became the numbers of the rows" in broken.stdout


def test_a_wrong_manifest_does_not_start(tmp_path: Path) -> None:
    script = tmp_path / "tool.py"
    script.write_text("import karta_tool\nkarta_tool.serve({'contract': 1}, print)\n")
    done = subprocess.run(  # noqa: S603
        [sys.executable, str(script), "check"],
        env={"PYTHONPATH": str(SCRIPT.parents[1])},
        capture_output=True,
        text=True,
    )
    assert (done.returncode, done.stderr) == (
        1,
        "The manifest is wrong: the manifest has no name.\n",
    )


def test_the_client_of_check_reads_errors(tool: Tool) -> None:
    connection = http.client.HTTPConnection("127.0.0.1", tool.port)
    connection.request("HEAD", "/manifest")
    assert connection.getresponse().status == 405
