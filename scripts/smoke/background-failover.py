"""The background check of CI (D-185): a schedule's download moves to another replica when
its own is stopped, and requests are answered all along, also without any background replica
and while one of the replicas that answer them is stopped.

    python3 -I scripts/smoke/background-failover.py APP_URL FILE_HOST

The stack must run already, with karta-app as KARTA_SERVER_ROLE=api,tiles and at least two
karta-background, and COMPOSE_FILE set so that `docker compose ps` in this directory finds
them. FILE_HOST is this machine as the containers reach it, listed in
KARTA_PROXY_ALLOW_PRIVATE: this script serves the schedule's file there. Signs in as
KARTA_ADMIN_EMAIL / KARTA_ADMIN_PASSWORD from the environment.

Prints one `ok`/`FAIL` line per check and exits non-zero on any failure. It leaves the
background replicas and one karta-app stopped.
"""

import importlib.util
import json
import os
import subprocess
import sys
import threading
import time
import urllib.request
from collections.abc import Callable
from datetime import UTC, datetime
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

# `python3 -I` leaves this directory out of the import path.
_spec = importlib.util.spec_from_file_location(
    "roundtrip", Path(__file__).with_name("backup-roundtrip.py")
)
rt = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(rt)
rt.label = "background"
check = rt.check

ROWS = 4_000
#: karta-app gives up below 10 KB a second. At this speed the file takes about 100 seconds.
SLOW_BYTES_PER_SECOND = 20_000
TICK_SECONDS = 0.1
#: The queue gives a silent worker's run to another once its lease is over. This must be longer
#: than the lease of the queue for downloads (120 s), so that anything that starts a second
#: time has shown itself by then.
LATE_START_SECONDS = 150
SLOWEST_ANSWER_SECONDS = 10

started = time.monotonic()


def info(what: str) -> None:
    print(f"info  background: {what} ({time.monotonic() - started:.0f} s)", flush=True)


def wait_until(found: Callable[[], object], seconds: float, every: float = 1):
    """What `found` returns, once it is true; None after `seconds`."""
    end = time.monotonic() + seconds
    while True:
        value = found()
        if value:
            return value
        if time.monotonic() >= end:
            return None
        time.sleep(every)


# --- The file, and the server that sends it ----------------------------------------------


def new_file(rows: int = ROWS) -> bytes:
    """Points with the column of the layer's first file, `n`, and one that makes them long."""
    features = [
        {
            "type": "Feature",
            "properties": {"n": i, "note": "x" * 380},
            "geometry": {
                "type": "Point",
                "coordinates": [13 + i % 100 * 0.01, 52 + i // 100 / 100],
            },
        }
        for i in range(rows)
    ]
    return json.dumps({"type": "FeatureCollection", "features": features}).encode()


class FileServer:
    """Sends one file: slowly while `slow` is set, else at once."""

    def __init__(self, body: bytes, address: str = "0.0.0.0") -> None:  # noqa: S104
        self.body = body
        self.slow = True
        #: One entry for each request: the bytes sent so far, and whether that was all.
        self.downloads: list[dict] = []
        outer = self

        class Handler(BaseHTTPRequestHandler):
            timeout = 10

            def log_message(self, *args):
                pass

            def do_GET(self) -> None:
                if self.path != "/points.geojson":
                    self.send_error(404)
                    return
                outer.send(self)

        self.server = ThreadingHTTPServer((address, 0), Handler)
        self.port = self.server.server_address[1]
        threading.Thread(target=self.server.serve_forever, daemon=True).start()

    def send(self, handler: BaseHTTPRequestHandler) -> None:
        download = {"sent": 0, "whole": False}
        self.downloads.append(download)
        step = int(SLOW_BYTES_PER_SECOND * TICK_SECONDS) if self.slow else len(self.body)
        try:
            handler.send_response(200)
            handler.send_header("Content-Type", "application/geo+json")
            handler.send_header("Content-Length", str(len(self.body)))
            handler.end_headers()
            for at in range(0, len(self.body), step):
                part = self.body[at : at + step]
                handler.wfile.write(part)
                download["sent"] += len(part)
                if step < len(self.body):
                    time.sleep(TICK_SECONDS)
            download["whole"] = True
        except OSError:
            pass  # The replica was stopped, or has gone without a word.


# --- The containers ----------------------------------------------------------------------


def docker(*args: str) -> str:
    done = subprocess.run(  # noqa: S603
        ["docker", *args],  # noqa: S607
        check=True,
        capture_output=True,
        text=True,
        timeout=60,
    )
    return done.stdout


def stop_replica(container: str) -> None:
    """Stops it as `docker compose up` would, and checks that it wasn't killed."""
    begun = time.monotonic()
    docker("stop", "-t", "10", container)
    took = time.monotonic() - begun
    code = docker("inspect", "--format", "{{.State.ExitCode}}", container).strip()
    # 137: killed, because it didn't end in time.
    check(code != "137", f"the replica stops by itself, in {took:.1f} s", f"exit code {code}")


def running(service: str) -> list[str]:
    """The ids of a service's running containers."""
    return docker("compose", "ps", "--quiet", "--status", "running", service).split()


def connects_to(proc_net_tcp: str, port: int) -> bool:
    """Whether /proc/net/tcp or tcp6 shows an established connection to that port elsewhere."""
    for line in proc_net_tcp.splitlines():
        fields = line.split()
        # sl local_address rem_address st …; 01 is ESTABLISHED.
        if len(fields) > 3 and fields[3] == "01" and fields[2].endswith(f":{port:04X}"):
            return True
    return False


def downloading(containers: list[str], port: int) -> list[str]:
    return [
        c
        for c in containers
        if connects_to(docker("exec", c, "cat", "/proc/net/tcp", "/proc/net/tcp6"), port)
    ]


# --- Requests, all along -----------------------------------------------------------------


class Visitor(threading.Thread):
    """Reads the layer, a tile and the health route about twice a second until stopped."""

    def __init__(self, client, layer: str, slug: str) -> None:
        super().__init__(daemon=True)
        self.client, self.layer = client, layer
        self.tile = f"/ogc/collections/{slug}/tiles/WebMercatorQuad/0/0/0"
        self.answers = 0
        self.slowest = 0.0
        self.problems: list[str] = []
        self.done = threading.Event()

    def ask(self, method: str, path: str, **kwargs) -> bytes:
        begun = time.monotonic()
        try:
            status, body, _ = self.client.call(method, path, **kwargs)
        except OSError as e:
            status, body = type(e).__name__, b""
        self.slowest = max(self.slowest, time.monotonic() - begun)
        self.answers += 1
        if status != 200:
            self.problems.append(f"{method} {path}: {status}")
        return body

    def run(self) -> None:
        token, renew_at = "", 0.0
        while not self.done.is_set():
            if time.monotonic() >= renew_at:
                body = self.ask("POST", "/api/tile-tokens", body={})
                token = json.loads(body)["token"] if body.startswith(b"{") else ""
                renew_at = time.monotonic() + 60
            self.ask("GET", "/api/health")
            self.ask("GET", f"/api/layers/{self.layer}")
            self.ask("GET", self.tile, headers={"Authorization": f"Bearer {token}"})
            self.done.wait(0.5)

    def report(self, when: str) -> None:
        """Checks the answers since the last report."""
        answers, problems, slowest = self.answers, self.problems, self.slowest
        self.answers, self.problems, self.slowest = 0, [], 0.0
        check(
            answers > 0 and not problems and slowest < SLOWEST_ANSWER_SECONDS,
            f"requests were answered {when}: {answers}, the slowest in {slowest:.1f} s",
            f"{len(problems)} went wrong: {'; '.join(problems[:5])}",
        )


# --- The check ---------------------------------------------------------------------------


def replace_jobs(c, layer: str) -> list[dict]:
    status, d = c.json("GET", "/api/jobs?type=vector_ingest&sort=-created&limit=50")
    if status != 200:
        raise RuntimeError(f"GET /api/jobs answered {status}")
    return [job for job in d["jobs"] if job["layerId"] == layer]


def schedule_of(c, layer: str) -> dict:
    status, d = c.json("GET", f"/api/layers/{layer}/schedule")
    return (d.get("schedule") or {}) if status == 200 else {}


def move_a_run(c, layer: str, files: FileServer, url: str) -> bool:
    """Starts a run, stops the replica that downloads, and follows the run to its end."""
    workers, web = running("karta-background"), running("karta-app")
    if not check(
        len(workers) >= 2 and len(web) >= 2,
        "two replicas for requests and two for background work",
        f"{len(web)} and {len(workers)}",
    ):
        return False
    before = {job["id"] for job in replace_jobs(c, layer)}
    status, d = c.json("PUT", f"/api/layers/{layer}/schedule", {"url": url, "every": None})
    if not check(status == 200, "an admin saves a private address", f"HTTP {status} {d}"):
        return False
    status, d = c.json("POST", f"/api/layers/{layer}/schedule/run")
    if not check(status == 202, "a run is asked for", f"HTTP {status} {d}"):
        return False

    # Some seconds into the file, with most of it still to come.
    middle = SLOW_BYTES_PER_SECOND * 5
    begun = wait_until(lambda: files.downloads and files.downloads[0]["sent"] >= middle, 90)
    if not check(bool(begun), "the download begins", f"{files.downloads} {schedule_of(c, layer)}"):
        return False
    found = downloading(workers + web, files.port)
    if not check(
        len(found) == 1 and found[0] in workers,
        "one background replica downloads, and none that answers requests",
        f"{len(found)} replicas, {sum(f in web for f in found)} of them karta-app",
    ):
        return False
    info(f"replica {found[0][:12]} has {files.downloads[0]['sent']} of {len(files.body)} bytes")

    files.slow = False
    stopped_at = time.monotonic()
    stop_replica(found[0])

    seen: set[str | None] = set()

    def ended() -> dict | None:
        schedule = schedule_of(c, layer)
        if schedule:
            seen.add(schedule["lastStatus"])
        return schedule if schedule.get("endedAt") else None

    first = wait_until(ended, 180)
    if not check(bool(first), "the run ends on another replica", str(schedule_of(c, layer))):
        return False
    info("the run has ended")
    check(
        first["lastStatus"] == "ok" and first["failures"] == 0 and seen <= {"running", "ok"},
        "it ends as ok, and was never shown as failed",
        f"{first['lastStatus']}, {first['failures']} failures, seen {seen}, {first['lastError']}",
    )

    # Whatever would start again late has done so by now.
    time.sleep(max(0.0, stopped_at + LATE_START_SECONDS - time.monotonic()))
    last = schedule_of(c, layer)
    check(
        (last.get("endedAt"), last.get("lastStatus")) == (first["endedAt"], "ok"),
        "it ended once",
        f"{first['endedAt']}, then {last.get('lastStatus')} {last.get('endedAt')}",
    )
    jobs = [job for job in replace_jobs(c, layer) if job["id"] not in before]
    check(
        [(job["id"], job["status"]) for job in jobs] == [(last.get("jobId"), "succeeded")],
        "exactly one replace job was made for it",
        str([(job["id"], job["status"]) for job in jobs]),
    )
    _, d = c.json("GET", "/api/audit?action=scheduled_refresh&entityType=layer&limit=50")
    entries = [e for e in d.get("events", []) if e["entityId"] == layer]
    check(len(entries) == 1, "the audit log has it once", f"{len(entries)} entries")
    whole = [download["whole"] for download in files.downloads]
    check(
        whole[0] is False and whole.count(True) == 1,
        "the first download was cut, and the whole file sent once",
        str(files.downloads),
    )
    status, d = c.json("GET", f"/api/layers/{layer}/items/count")
    check(status == 200 and d.get("count") == ROWS, f"the {ROWS} new rows are there", str(d))
    return True


def without_background(c, layer: str, visitor: Visitor) -> None:
    status, d = c.json("GET", "/api/background")
    at = d.get("lastRoundAt")
    age = (datetime.now(UTC) - datetime.fromisoformat(at)).total_seconds() if at else None
    check(
        status == 200 and d.get("stalled") is False and age is not None and age < 150,
        "the last round is recent, and nothing is stalled",
        f"HTTP {status} {d}",
    )
    visitor.report("while the run moved")
    docker("stop", "-t", "10", *running("karta-background"))
    left = running("karta-background")
    check(not left, "every background replica is stopped", str(left))
    time.sleep(5)
    status, _ = c.json("PATCH", f"/api/layers/{layer}", {"title": "Without background work"})
    check(status == 200, "a layer can be changed without them", f"HTTP {status}")
    status, d = c.json("POST", f"/api/layers/{layer}/schedule/run")
    check(
        status == 202 and d["schedule"]["lastStatus"] == "running",
        "a run can be asked for, and waits",
        f"HTTP {status} {d}",
    )
    visitor.report("without any background replica")


#: Run in a karta-app container, so that the stream is that replica's own.
OPEN_EVENTS = """
fetch(`http://127.0.0.1:${process.env.KARTA_PORT || 3000}/api/events`, {
  headers: { cookie: process.env.CHECK_COOKIE },
  signal: AbortSignal.timeout(60_000),
}).then(async (r) => {
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  for await (const part of r.body) process.stdout.write(part);
});
"""


def cookies_of(c) -> str:
    jar = next(
        h.cookiejar for h in c.opener.handlers if isinstance(h, urllib.request.HTTPCookieProcessor)
    )
    return "; ".join(f"{cookie.name}={cookie.value}" for cookie in jar)


def without_one_web_replica(c, visitor: Visitor) -> None:
    web = running("karta-app")
    if not check(len(web) >= 2, "two replicas answer requests", str(len(web))):
        return
    with subprocess.Popen(  # noqa: S603
        ["docker", "exec", "-e", "CHECK_COOKIE", web[0], "node", "-e", OPEN_EVENTS],  # noqa: S607
        env={**os.environ, "CHECK_COOKIE": cookies_of(c)},
        stdout=subprocess.PIPE,
        text=True,
    ) as stream:
        first = stream.stdout.readline().strip()
        if not check(first == "event: ping", "an event stream is open", first):
            return
        stop_replica(web[0])
    time.sleep(5)
    check(running("karta-app") == web[1:], "the other replica still runs")
    visitor.report("while a replica that answers them was stopped")


def main() -> int:
    if len(sys.argv) != 3:
        print(__doc__, file=sys.stderr)
        return 2
    app, host = sys.argv[1:]
    c = rt.Client(app)
    if not check(c.sign_in(), "signed in"):
        return 1
    layer = rt.upload_layer(c)
    if layer is None:
        return 1
    _, d = c.json("GET", f"/api/layers/{layer}")
    files = FileServer(new_file())
    visitor = Visitor(c, layer, d["layer"]["slug"])
    visitor.start()
    info("the layer is there")
    if move_a_run(c, layer, files, f"http://{host}:{files.port}/points.geojson"):
        without_background(c, layer, visitor)
        without_one_web_replica(c, visitor)
    visitor.done.set()
    info("done")
    return 1 if rt.failures else 0


if __name__ == "__main__":
    sys.exit(main())
