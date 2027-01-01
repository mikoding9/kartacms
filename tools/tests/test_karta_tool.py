"""The protocol of custom tools, against a real server of its own process."""

import base64
import contextlib
import copy
import email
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
from urllib.parse import urlsplit

import echo_tool
import pytest

import karta_tool

FIXTURES = echo_tool.FIXTURES
MANIFEST = echo_tool.MANIFEST
MANIFESTS = json.loads((FIXTURES / "manifests.json").read_text(encoding="utf-8"))
PARAMS = json.loads((FIXTURES / "params.json").read_text(encoding="utf-8"))
PROTOCOL = json.loads((FIXTURES / "protocol.json").read_text(encoding="utf-8"))
PROCESS = json.loads((FIXTURES / "process.json").read_text(encoding="utf-8"))
EXECUTION = "/processes/echo/execution"
EXECUTE = b"POST /processes/echo/execution HTTP/1.1"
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
        (folder / "grid.tif").write_bytes(TIFF)
        (folder / "text").write_bytes(b"hello")
        self.offer = karta_tool._Offer(
            {"geopackage": geopackage, "geotiff": folder / "grid.tif", "text": folder / "text"}
        )
        threading.Thread(target=self.offer.serve_forever, args=(0.02,), daemon=True).start()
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
            return self.ask("GET", "/")[0] == 200
        return False

    def order(self, label: str = "a", **changes: Any) -> dict[str, Any]:
        inputs = {"label": label, "areas": self.offer.links["geopackage"]}
        return {"inputs": inputs, "response": "document"} | changes

    def started(self, label: str, **changes: Any) -> str:
        status, body = self.ask("POST", EXECUTION, self.order(label, **changes))
        assert status == 201, body
        return f"/jobs/{body['jobID']}"

    def finished(self, job: str) -> dict[str, Any]:
        wait_for(lambda: self.ask("GET", job)[1]["status"] not in ("accepted", "running"))
        return self.ask("GET", job)[1]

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
        self.offer.shutdown()
        self.offer.server_close()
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


def test_the_process_of_the_manifest() -> None:
    assert {"$comment": PROCESS["$comment"], **karta_tool.describe(MANIFEST)} == PROCESS


def test_exclusive_limits() -> None:
    schema = {"type": "number", "minimum": 1, "exclusiveMinimum": 0, "exclusiveMaximum": 5}
    found = karta_tool._value_schema({"type": "array", "items": schema})["items"]
    assert found == {"type": "number", "minimum": 1, "maximum": 5, "exclusiveMaximum": True}
    found = karta_tool._value_schema({"minimum": 1, "exclusiveMinimum": 1})
    assert found == {"minimum": 1, "exclusiveMinimum": True}


def fits(found: Any, wanted: Any) -> bool:
    if isinstance(wanted, dict) and isinstance(found, dict):
        return found.keys() == wanted.keys() and all(fits(found[n], wanted[n]) for n in wanted)
    return wanted in ("*", found)


@pytest.mark.parametrize("scenario", PROTOCOL["scenarios"], ids=lambda one: one["name"])
def test_protocol(tool: Tool, scenario: dict[str, Any]) -> None:
    known: dict[str, str] = {
        f"link to {name}": link["href"] for name, link in tool.offer.links.items()
    }

    def filled(value: Any) -> Any:
        text = json.dumps(value)
        for name, one in known.items():
            text = text.replace(f"{{{name}}}", one)
        return json.loads(text)

    for exchange in scenario["exchanges"]:
        request = filled(exchange["request"])
        body = b"hello" if "file" in request else request.get("json")
        status, answer = tool.ask(request["method"], request["path"], body)
        while "until" in exchange and answer.get("status") in ("accepted", "running"):
            time.sleep(0.02)
            status, answer = tool.ask(request["method"], request["path"], body)
        where = f"{request['method']} {request['path']}: {answer!r}"
        assert status == exchange["status"], where
        match exchange["body"]:
            case "process":
                assert {**answer, "links": "*", "$comment": "*"} == {
                    **PROCESS,
                    "links": "*",
                    "$comment": "*",
                }
            case "geopackage":
                assert answer.startswith(b"SQLite format 3\0")
            case wanted:
                assert fits(answer, wanted), where
                known["id"] = answer.get("jobID", known.get("id", ""))
                if "result" in answer:
                    known["result"] = urlsplit(answer["result"]["href"]).path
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
        "/jobs/../../etc/passwd",
        "/jobs/%2e%2e/results",
        "//etc/passwd",
        "/jobs//results",
        "/jobs/x/results/result/../../..",
        "/jobs",
        "/processes/",
        "/processes/echo/",
        "http://example.org/processes",
        "*",
        "/" + "a" * 5000,
    ],
)
def test_paths_reach_nothing(tool: Tool, path: str) -> None:
    for method in ("GET", "PUT", "POST", "DELETE"):
        assert tool.ask(method, path)[0] in (404, 405)


@pytest.mark.parametrize(
    ("request_", "status"),
    [
        (b"nonsense\r\n\r\n", b"400"),
        (b"\x16\x03\x01\x02\x00\x01\x00\x01\xfc\x03\x03\r\n\r\n", b"400"),
        (b"BREW /api HTTP/1.1\r\n\r\n", b"501"),
        (b"GET /" + b"a" * 70_000 + b" HTTP/1.1\r\n\r\n", b"414"),
        (b"GET /api HTTP/1.1\r\n" + b"a: b\r\n" * 200 + b"\r\n", b"431"),
        (
            EXECUTE + b"\r\nTransfer-Encoding: chunked\r\n\r\n0\r\n\r\n",
            b"411",
        ),
        (
            EXECUTE + b"\r\nContent-Type: application/json\r\n\r\n{}",
            b"411",
        ),
        (EXECUTE + b"\r\nContent-Length: -1\r\n\r\n", b"400"),
        (EXECUTE + b"\r\nContent-Length: 1_0\r\n\r\n", b"400"),
        (
            EXECUTE + b"\r\nContent-Length: 2\r\nContent-Length: 3\r\n\r\n{}",
            b"400",
        ),
        (
            EXECUTE + b"\r\nContent-Type: application/json\r\nContent-Length: 999999999\r\n\r\n",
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
        b'{"inputs": {"label": "a", "share": NaN}}',
        b'{"inputs": {"label": "a", "share": 1e999}}',
        b'{"inputs": "areas"}',
        b'{"inputs": {"label": "a", "areas": ["x"]}}',
        b'{"inputs": {"\\ud800": 1}}',
        b'{"inputs": {"label": "a", "areas": {"href": 7}}}',
        b'{"inputs": {"label": "a", "areas": {"value": null}}}',
        b'{"inputs": {"label": "a"}, "subscriber": {"successUri": "http://127.0.0.1/"}}',
    ],
)
def test_broken_bodies(tool: Tool, body: bytes) -> None:
    status, answer = tool.ask("POST", EXECUTION, body, {"Content-Type": "application/json"})
    assert (status, answer["type"]) == (400, "InvalidParameterValue")
    assert tool.files() == []


def test_a_web_page_cannot_start_a_run(tool: Tool) -> None:
    body = json.dumps(tool.order()).encode()
    assert tool.ask("POST", EXECUTION, body, {"Content-Type": "text/plain"})[0] == 415


def test_a_second_request_in_one_connection_is_not_read(tool: Tool) -> None:
    answer = tool.raw(EXECUTE + b"\r\nContent-Length: 0\r\n\r\nGET /api HTTP/1.1\r\n\r\n")
    assert answer.count(b"HTTP/1.1") == 1


# --- Files that come by link --------------------------------------------------------------


class Giver:
    """Gives whatever ``act`` writes for each request, one after the other; the last stays."""

    def __init__(self, *acts: Any) -> None:
        self.acts = list(acts)
        self.asked: list[bytes] = []
        self.server = socket.create_server(("127.0.0.1", 0))
        self.link = {"href": f"http://127.0.0.1:{self.server.getsockname()[1]}/file?a=1#b"}
        threading.Thread(target=self._serve, daemon=True).start()

    def _serve(self) -> None:
        with contextlib.suppress(OSError):
            while True:
                connection, _ = self.server.accept()
                self.asked.append(connection.recv(65536))
                act = self.acts.pop(0) if len(self.acts) > 1 else self.acts[0]
                with connection, contextlib.suppress(OSError):
                    act(connection) if callable(act) else connection.sendall(act)


def answer(content: bytes, length: int | None = None, status: str = "200 OK") -> bytes:
    size = len(content) if length is None else length
    return f"HTTP/1.1 {status}\r\nContent-Length: {size}\r\n\r\n".encode() + content


def by_link(tool: Tool, giver: Giver) -> str:
    return tool.started("a", inputs={"label": "a", "areas": giver.link})


@pytest.mark.parametrize(
    ("given", "words"),
    [
        (answer(b"", MAX_BYTES + 1), f"larger than this tool takes ({MAX_BYTES} bytes)"),
        (answer(b"", status="404 Not Found"), "could not get the file areas (status 404)"),
        (
            b"HTTP/1.1 302 Found\r\nLocation: http://127.0.0.1/\r\nContent-Length: 0\r\n\r\n",
            "could not get the file areas (status 302)",
        ),
        (b"HTTP/1.1 200 OK\r\n\r\nSQLite", "the file areas answers without its length"),
    ],
)
def test_a_link_that_gives_no_file(tool: Tool, given: bytes, words: str) -> None:
    giver = Giver(given)
    status = tool.finished(by_link(tool, giver))
    assert (status["status"], words in status["message"]) == ("failed", True), status
    assert len(giver.asked) == 1
    assert giver.asked[0].startswith(b"GET /file?a=1 HTTP/1.1\r\n")


def test_a_link_that_breaks_off_is_asked_again(tool: Tool) -> None:
    cut_off = answer(tool.areas[:5000], len(tool.areas))
    giver = Giver(cut_off, answer(tool.areas))
    assert tool.finished(by_link(tool, giver))["status"] == "successful"
    assert len(giver.asked) == 2


def test_a_link_that_always_breaks_off(tool: Tool) -> None:
    giver = Giver(answer(tool.areas[:5000], len(tool.areas)))
    status = tool.finished(by_link(tool, giver))
    assert status["message"] == "The tool could not get the file areas from Karta."
    assert len(giver.asked) == karta_tool.TRIES


def test_a_link_without_a_path(tool: Tool) -> None:
    for end, path in (("", b"/"), ("?a=1", b"/?a=1"), ("//b/c", b"//b/c")):
        giver = Giver(answer(tool.areas))
        giver.link["href"] = giver.link["href"].removesuffix("/file?a=1#b") + end
        job = by_link(tool, giver)
        assert tool.finished(job)["status"] == "successful"
        assert giver.asked[0].startswith(b"GET " + path + b" HTTP/1.1\r\n")
        tool.ask("DELETE", job)


@pytest.mark.skipif(os.geteuid() == 0, reason="root may write everywhere")
def test_a_disk_that_refuses(tool: Tool) -> None:
    go = threading.Event()

    def later(connection: socket.socket) -> None:
        go.wait(10)
        connection.sendall(answer(tool.areas))

    giver = Giver(later)
    job = by_link(tool, giver)
    (folder,) = tool.files()
    folder.chmod(0o500)
    go.set()
    try:
        status = tool.finished(job)
    finally:
        folder.chmod(0o700)
    assert status["message"] == "The tool can't store the files it gets."
    assert len(giver.asked) == 1


def test_a_job_deleted_while_a_file_arrives(tool: Tool) -> None:
    def slow(connection: socket.socket) -> None:
        connection.sendall(answer(tool.areas[:5000], 100_000))
        connection.recv(1)

    job = by_link(tool, Giver(slow))
    wait_for(lambda: list(tool.files()[0].glob("0.gpkg")))
    assert tool.ask("GET", job)[1]["status"] == "accepted"
    began = time.monotonic()
    assert tool.ask("DELETE", job)[0] == 200
    assert time.monotonic() - began < 5
    assert tool.files() == []
    assert tool.finished(tool.started("next"))["status"] == "successful"


def test_links_lead_to_the_one_who_asks_only(tool: Tool) -> None:
    for link in (
        "http://127.0.0.2/x",
        "http://localhost/x",
        "http://[::1]/x",
        "http://2130706433/x",
        "http://127.0.0.1@192.0.2.1/x",
        "http://a@127.0.0.1/x",
        "http://127.0.0.1:99999/x",
        "http://127.0.0.1/ x",
        "https://127.0.0.1/x",
        "file:///etc/passwd",
        "//127.0.0.1/x",
        "",
    ):
        inputs = {"label": "a", "areas": {"href": link}}
        status, body = tool.ask("POST", EXECUTION, tool.order(inputs=inputs))
        assert (status, "the link of areas" in body["detail"].lower()) == (400, True), link


def test_parameters_by_link(tool: Tool, tmp_path: Path) -> None:
    inputs = tool.order()["inputs"]
    inputs["label"] = Giver(answer(b'"linked"')).link
    job = tool.started("", inputs=inputs)
    assert tool.finished(job)["status"] == "successful"
    assert tool.ask("GET", f"{job}/results/report")[1]["used"]["label"] == "linked"
    tool.ask("DELETE", job)
    for content, words in ((b"7", "Label must be a text"), (b"{", "isn't JSON")):
        inputs["label"] = Giver(answer(content)).link
        job = tool.started("", inputs=inputs)
        assert words in tool.finished(job)["message"]
        tool.ask("DELETE", job)


def test_a_file_inside_the_request(tool: Tool) -> None:
    text = base64.b64encode(tool.areas).decode()
    for value in (text, {"value": text, "mediaType": karta_tool.GEOPACKAGE}):
        inputs = {"label": {"value": "a"}, "areas": value}
        job = tool.started("", inputs=inputs)
        assert tool.finished(job)["status"] == "successful"
        tool.ask("DELETE", job)
    large = base64.b64encode(tool.areas + b"\0" * MAX_BYTES).decode()
    wrong = base64.b64encode(TIFF).decode()
    for value, status in ((large, 413), (wrong, 400)):
        order = tool.order(inputs={"label": "a", "areas": value})
        assert tool.ask("POST", EXECUTION, order)[0] == status


# --- The outputs, as the standard has them ------------------------------------------------


def exchange(tool: Tool, path: str) -> tuple[int, http.client.HTTPMessage, bytes]:
    connection = http.client.HTTPConnection("127.0.0.1", tool.port, timeout=10)
    with contextlib.closing(connection):
        connection.request("GET", path)
        response = connection.getresponse()
        return response.status, response.headers, response.read()


def results(tool: Tool, **order: Any) -> tuple[int, http.client.HTTPMessage, bytes, str]:
    job = tool.started("a", **order)
    assert tool.finished(job)["status"] == "successful"
    status, headers, body = exchange(tool, f"{job}/results")
    if status != 204:
        assert int(headers["Content-Length"]) == len(body)
    layer = tool.ask("GET", f"{job}/results/result")[1]
    assert layer.startswith(b"SQLite")
    assert tool.ask("GET", f"{job}/results/other")[0] == 404
    tool.ask("DELETE", job)
    return status, headers, body, layer


REPORT = {"used": {"label": "a", "count": 2}, "notes": ["One note."]}


def test_one_raw_output(tool: Tool) -> None:
    _, headers, body, layer = results(tool, response="raw", outputs={"result": {}})
    assert (headers["Content-Type"], body) == (karta_tool.GEOPACKAGE, layer)
    _, headers, body, _ = results(tool, response="raw", outputs={"report": {}})
    assert (headers["Content-Type"], json.loads(body)) == ("application/json", REPORT)


def test_raw_outputs_together(tool: Tool) -> None:
    """What a client gets that asks for nothing special."""
    _, headers, body, layer = results(tool, response="raw")
    whole = email.message_from_bytes(f"Content-Type: {headers['Content-Type']}\n\n".encode() + body)
    assert whole.get_content_type() == "multipart/related"
    parts = {part["Content-ID"]: part for part in whole.get_payload()}
    assert list(parts) == ["<result>", "<report>"]
    assert parts["<result>"].get_content_type() == karta_tool.GEOPACKAGE
    assert layer in body
    assert json.loads(parts["<report>"].get_payload()) == REPORT
    outputs = {"result": {"transmissionMode": "reference"}, "report": {}}
    _, headers, body, _ = results(tool, response="raw", outputs=outputs)
    whole = email.message_from_bytes(f"Content-Type: {headers['Content-Type']}\n\n".encode() + body)
    first, second = whole.get_payload()
    assert first["Content-Location"].endswith("/results/result")
    assert (first.get_payload().strip(), json.loads(second.get_payload())) == ("", REPORT)


def test_raw_outputs_by_reference(tool: Tool) -> None:
    outputs = {name: {"transmissionMode": "reference"} for name in ("result", "report")}
    status, headers, body, _ = results(tool, response="raw", outputs=outputs)
    assert (status, body, headers["Link"].count("rel=")) == (204, b"", 2)


def test_a_document_with_the_file_in_it(tool: Tool) -> None:
    _, _, body, layer = results(tool)
    found = json.loads(body)
    assert base64.b64decode(found["result"]["value"]) == layer
    assert found["report"] == {"value": REPORT}
    _, _, body, _ = results(tool, outputs={"report": {}})
    assert json.loads(body) == {"report": {"value": REPORT}}


def test_the_service_describes_itself(tool: Tool) -> None:
    landing = tool.ask("GET", "/")[1]
    links = {
        link["rel"].rsplit("/", 1)[-1]: urlsplit(link["href"]).path for link in landing["links"]
    }
    assert links == {
        "self": "/",
        "service-desc": "/api",
        "conformance": "/conformance",
        "processes": "/processes",
    }
    assert "/jobs/{jobID}" in tool.ask("GET", "/api")[1]["paths"]
    assert len(tool.ask("GET", "/conformance")[1]["conformsTo"]) == 4
    (one,) = tool.ask("GET", "/processes?limit=1")[1]["processes"]
    assert (one["id"], one["version"], "inputs" in one) == ("echo", "1.0.0", False)


def test_a_host_header_with_nonsense_makes_no_link(tool: Tool) -> None:
    answer = tool.raw(b'GET / HTTP/1.1\r\nHost: a"b/c\r\n\r\n')
    assert b'"href": "/processes"' in answer


# --- Connections and ids ------------------------------------------------------------------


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
    jobs = [two.started("a"), two.started("a")]
    assert all(re.fullmatch("/jobs/[0-9a-f]{32}", job) for job in jobs)
    names = str(two.files())
    assert not any(job.rsplit("/", 1)[1] in names for job in jobs)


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
        ("folder", "the tool wrote no result"),
    ],
)
def test_a_job_that_goes_wrong(tool: Tool, label: str, message: str) -> None:
    run = tool.started(label)
    status = tool.finished(run)
    assert status["status"] == "failed"
    assert message in status["message"]
    assert "secret" not in status["message"]
    # Nothing of it stays but the answer, and the tool goes on.
    assert not list(tool.files()[0].glob("*.gpkg"))
    assert tool.ask("DELETE", run)[0] == 200
    assert tool.finished(tool.started("next"))["status"] == "successful"


@pytest.mark.parametrize("label", ["thread", "chatty"])
def test_a_job_with_bad_habits_still_ends(tool: Tool, label: str) -> None:
    assert tool.finished(tool.started(label))["status"] == "successful"


@pytest.mark.parametrize("label", ["hang", "family"])
def test_cancelling_kills_everything_and_clears_the_files(tool: Tool, label: str) -> None:
    run = tool.started(label)
    pid, folder = tool.trace(label).split(" ", 1)
    pids = [int(pid)] + ([int(tool.trace("child"))] if label == "family" else [])
    assert all(map(alive, pids))
    assert Path(folder).is_dir()
    assert tool.ask("DELETE", run)[0] == 200
    assert not Path(folder).exists()
    assert tool.files() == []
    wait_for(lambda: not any(map(alive, pids)))
    assert tool.finished(tool.started("next"))["status"] == "successful"


def test_programs_left_behind_are_killed(tool: Tool) -> None:
    assert tool.finished(tool.started("orphan"))["status"] == "successful"
    wait_for(lambda: not alive(int(tool.trace("child"))))


def test_two_runs_at_once(two: Tool) -> None:
    hanging, other = two.started("hang"), two.started("b")
    body = two.order("c")
    assert two.ask("POST", EXECUTION, body)[0] == 503
    assert two.finished(other)["status"] == "successful"
    # A run that is done holds its place until it is deleted.
    assert two.ask("POST", EXECUTION, body)[0] == 503
    assert two.ask("GET", hanging)[1]["status"] == "running"
    assert two.ask("DELETE", hanging)[0] == 200
    assert two.ask("GET", f"{other}/results/result")[1].startswith(b"SQLite")
    assert two.ask("DELETE", other)[0] == 200
    assert two.files() == []


def test_many_clients_get_no_more_places_than_there_are(two: Tool) -> None:
    statuses: list[int] = []
    body = two.order()
    threads = [
        threading.Thread(target=lambda: statuses.append(two.ask("POST", EXECUTION, body)[0]))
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


def test_the_image_is_in_the_description(tmp_path: Path) -> None:
    tool = Tool(tmp_path, KARTA_TOOL_IMAGE="example.org/echo@sha256:0")
    try:
        extras = tool.ask("GET", "/processes/echo")[1]["additionalParameters"]["parameters"]
        assert {"name": "karta-image", "value": ["example.org/echo@sha256:0"]} in extras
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
    connection.request("HEAD", "/processes")
    assert connection.getresponse().status == 405
