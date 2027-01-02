"""The worker's process on the real queue (D-279): what a job meets when its worker is
killed, frozen or stopped, or PostgreSQL is away, at each moment of its life.

The worker is a process of its own (queue_process.py). Between it and PostgreSQL is a door
(:class:`Door`) that can be shut, or break right after a statement. Needs the database that
karta-app migrated, and no other worker on it.
"""

from __future__ import annotations

import json
import os
import select
import signal
import socket
import subprocess
import sys
import threading
import time
import uuid
from collections.abc import Callable, Iterator
from pathlib import Path
from typing import Any

import psycopg
import pytest
from psycopg.conninfo import conninfo_to_dict, make_conninfo
from psycopg.rows import dict_row

from karta_worker import queue
from karta_worker.db import Database, DbSettings
from karta_worker.queue import QueueWorker

pytestmark = pytest.mark.skipif(
    os.environ.get("KARTA_TEST_INGEST", "").lower() != "true",
    reason="set KARTA_TEST_INGEST=true to run the worker's database tests",
)

QUICK = {"HEARTBEAT_MS": 1000, "MAINTENANCE_MS": 500, "SWEEP_SECONDS": 1.0}
"""So that the tests need not wait. The lease stays long, as it is."""
CLAIM, COMPLETE, OURS = b"claim_many", b"workhorse.complete_", b"SET status = 'succeeded'"


class Door:
    """A way to PostgreSQL that can be shut, or break once at a statement."""

    def __init__(self, host: str, port: int) -> None:
        self.target = (host, port)
        self.is_open = True
        self.at: tuple[bytes, Callable[[], None], bool] | None = None
        self.pairs: list[tuple[socket.socket, socket.socket]] = []
        self.listener = socket.create_server(("127.0.0.1", 0))
        self.port = self.listener.getsockname()[1]
        threading.Thread(target=self._accept, daemon=True).start()

    def shut(self) -> None:
        self.is_open = False
        for pair in self.pairs:
            self._cut(*pair)
        self.pairs.clear()

    def open(self) -> None:
        self.is_open = True

    def once(self, statement: bytes, act: Callable[[], None], *, answered: bool) -> None:
        """``act`` when PostgreSQL has done the statement, and committed it where it is part of
        a transaction; its answer arrives, or is lost."""
        self.at = (statement, act, answered)

    @staticmethod
    def _cut(*sides: socket.socket) -> None:
        for side in sides:
            try:
                side.shutdown(socket.SHUT_RDWR)
            except OSError:
                pass
            side.close()

    def _accept(self) -> None:
        while True:
            try:
                client = self.listener.accept()[0]
            except OSError:
                return
            if not self.is_open:
                client.close()
                continue
            server = socket.create_connection(self.target)
            self.pairs.append((client, server))
            threading.Thread(target=self._serve, args=(client, server), daemon=True).start()

    def _serve(self, client: socket.socket, server: socket.socket) -> None:
        began: tuple[bytes, Callable[[], None], bool] | None = None
        hit: tuple[bytes, Callable[[], None], bool] | None = None
        try:
            while True:
                for side in select.select([client, server], [], [])[0]:
                    data = side.recv(65536)
                    if not data:
                        return
                    if side is client:
                        if self.at is not None and self.at[0] in data:
                            began, self.at = self.at, None
                            if began[0] != OURS:
                                hit, began = began, None
                        if began is not None and b"COMMIT" in data:
                            hit, began = began, None
                        server.sendall(data)
                    elif hit is not None and b"Z\x00\x00\x00\x05" in data:  # ready for more: done
                        hit[1]()
                        if not hit[2]:
                            return
                        client.sendall(data)
                        hit = None
                    else:
                        client.sendall(data)
        except OSError, ValueError:
            pass
        finally:
            self._cut(client, server)


class Env:
    def __init__(self, tmp: Path) -> None:
        self.url = Database.from_env().settings.url
        worker = conninfo_to_dict(self.url)
        self.door = Door(str(worker.get("host", "127.0.0.1")), int(worker.get("port", 5432)))
        admin = conninfo_to_dict(os.environ["KARTA_TEST_ADMIN_DATABASE_URL"])
        admin["dbname"] = worker.get("dbname", "karta")
        self.admin = psycopg.connect(make_conninfo(**admin), autocommit=True, row_factory=dict_row)
        self.log = tmp / "log"
        self.output = (tmp / "output").open("w+")
        self.processes: list[subprocess.Popen[bytes]] = []
        self.jobs: list[str] = []
        self.runs: list[str] = []

    def worker(self, **settings: Any) -> subprocess.Popen[bytes]:
        """A worker that is ready, behind the door."""
        info = {**conninfo_to_dict(self.url), "host": "127.0.0.1", "port": self.door.port}
        ready = self.said("process")
        process = subprocess.Popen(  # noqa: S603
            [
                sys.executable,
                Path(__file__).with_name("queue_process.py"),
                self.log,
                json.dumps({**QUICK, **settings}),
            ],
            env={**os.environ, "KARTA_WORKER_DATABASE_URL": make_conninfo(**info)},
            stdout=self.output,
            stderr=self.output,
        )
        self.processes.append(process)
        self.until(lambda: self.said("process") > ready)
        self.until(
            lambda: (
                process.poll() is not None
                or self.q(
                    "SELECT 1 FROM pg_stat_activity WHERE query ILIKE 'listen%%' "
                    "AND application_name = 'karta-worker'"
                )
            )
        )
        return process

    def add(self, message: str, timeout: float = 600, attempts: int = 3) -> str:
        job_id = str(uuid.uuid4())
        payload = {"job_id": job_id, "message": message}
        request = {
            "queue": "light",
            "type": "noop",
            "payload": payload,
            "maxAttempts": attempts,
            "executionTimeoutMs": int(timeout * 1000),
            "retryPolicy": {"type": "fixed", "delayMs": 100},
        }
        with self.admin.transaction():
            run = self.q(
                "SELECT task_id::text AS id FROM workhorse.enqueue_batch_v1("
                "jsonb_build_array(%s::jsonb))",
                json.dumps(request),
            )[0]["id"]
            self.q(
                "INSERT INTO karta.jobs (id, type, status, payload, run_id) "
                "VALUES (%s, 'noop', 'queued', %s::jsonb, %s)",
                job_id,
                json.dumps(payload),
                run,
            )
        self.jobs.append(job_id)
        self.runs.append(run)
        return job_id

    def q(self, query: str, *params: Any) -> list[dict[str, Any]]:
        cur = self.admin.execute(query, params)
        return cur.fetchall() if cur.description else []

    def row(self, job_id: str) -> dict[str, Any]:
        return self.q("SELECT * FROM karta.jobs WHERE id = %s", job_id)[0]

    def state(self, job_id: str) -> tuple[str, int]:
        row = self.row(job_id)
        return row["status"], row["attempts"]

    def in_queue(self, job_id: str) -> tuple[str, int]:
        """The run's state, and which of its attempts it is at."""
        rows = self.q(
            "SELECT state, current_attempt FROM workhorse.task_runtime WHERE task_id::text = %(r)s "
            "UNION ALL SELECT state, current_attempt FROM workhorse.task_outcome "
            "WHERE task_id::text = %(r)s".replace("%(r)s", "%s"),
            *[self.row(job_id)["run_id"]] * 2,
        )
        return rows[0]["state"], rows[0]["current_attempt"]

    def said(self, what: str, job_id: str = "") -> int:
        lines = self.log.read_text().splitlines() if self.log.exists() else []
        return sum(line.startswith(f"{what} {job_id}".rstrip()) for line in lines)

    def until(self, there: Callable[[], Any], seconds: float = 30) -> None:
        end = time.monotonic() + seconds
        while not there():
            if time.monotonic() > end:
                self.output.seek(0)
                log = self.log.read_text() if self.log.exists() else ""
                pytest.fail(f"it did not happen in {seconds} s\n{log}\n{self.output.read()}")
            time.sleep(0.05)

    def exit_of(self, process: subprocess.Popen[bytes], seconds: float = 10) -> int:
        """Its exit code; when it does not end in time, also where its threads are."""
        try:
            return process.wait(seconds)
        except subprocess.TimeoutExpired:
            process.send_signal(signal.SIGUSR1)
            time.sleep(1)
            self.output.seek(0)
            pytest.fail(f"it did not end in {seconds} s\n{self.output.read()}")

    def started(self, job_id: str) -> None:
        self.until(lambda: self.said("start", job_id))

    def ended(self, job_id: str, seconds: float = 30) -> None:
        """In our row, and then in the queue."""
        self.until(lambda: self.row(job_id)["finished_at"] is not None, seconds)
        self.until(lambda: self.in_queue(job_id)[0] in ("succeeded", "failed", "canceled"))

    def close(self) -> None:
        for process in self.processes:
            if process.poll() is None:
                process.kill()
                process.wait()
        self.door.shut()
        self.door.listener.close()
        self.q("DELETE FROM karta.jobs WHERE id = ANY(%s::uuid[])", self.jobs)
        self.q("DELETE FROM workhorse.task WHERE id = ANY(%s::uuid[])", self.runs)
        self.admin.close()
        self.output.close()


@pytest.fixture
def env(tmp_path: Path) -> Iterator[Env]:
    e = Env(tmp_path)
    try:
        yield e
    finally:
        e.close()


# --- Ends --------------------------------------------------------------------------------


def test_a_job_ends_once_however_it_ends(env: Env) -> None:
    env.worker()
    good, refused, broken = env.add("quick"), env.add("refuse"), env.add("break")
    for job_id in (good, refused, broken):
        env.ended(job_id)
    time.sleep(1)
    assert env.state(good) == ("succeeded", 1)
    assert env.state(refused) == env.state(broken) == ("failed", 1)
    assert env.row(refused)["error"] == "No."
    assert env.in_queue(good) == ("succeeded", 1)
    assert env.in_queue(refused) == env.in_queue(broken) == ("failed", 1)
    assert env.said("start") == 3


def test_out_of_time(env: Env) -> None:
    """Ended before the queue would start another attempt, also one that does not listen."""
    env.worker()
    listens, deaf = env.add("wait:60", timeout=12), env.add("deaf:14", timeout=12)
    env.ended(listens)
    assert env.state(listens) == ("failed", 1)
    assert "stopped" in env.row(listens)["error"]
    env.until(lambda: env.in_queue(deaf)[0] == "failed")
    assert env.state(deaf) == ("failed", 1)  # first, or karta-app would take it for lost
    assert env.said("discard", deaf) == 0
    env.until(lambda: env.said("discard", deaf))  # it wakes up, and clears away
    assert env.said("start") == 2
    assert env.in_queue(listens) == env.in_queue(deaf) == ("failed", 1)


def test_cancelled_in_the_queue(env: Env) -> None:
    env.worker()
    job_id = env.add("wait:60")
    env.started(job_id)
    env.q("SELECT status FROM workhorse.cancel_v1(%s::uuid)", env.row(job_id)["run_id"])
    env.ended(job_id)
    assert env.state(job_id) == ("failed", 1)
    assert env.in_queue(job_id) == ("canceled", 1)


# --- The worker dies, sleeps or stops ------------------------------------------------------


def test_killed_at_work(env: Env) -> None:
    first = env.worker()
    job_id = env.add("wait:2")
    env.started(job_id)
    first.kill()
    first.wait()
    env.worker()
    env.ended(job_id, 15)  # found by the sweep, long before the lease ends
    assert env.state(job_id) == ("succeeded", 2)


def test_a_silent_worker_of_another_machine(env: Env) -> None:
    """Its machine died, or lost its way here: then it can record nothing any more."""
    first = env.worker()
    job_id = env.add("wait:8")
    env.started(job_id)
    first.send_signal(signal.SIGSTOP)
    env.q(
        "UPDATE workhorse.task_runtime SET worker_id = 'elsewhere' || substr(worker_id, "
        "strpos(worker_id, '-')) WHERE task_id = %s::uuid",
        env.row(job_id)["run_id"],
    )
    env.worker(SILENT_SECONDS=3)
    env.until(lambda: env.said("start", f"{job_id} 2"), 15)
    first.send_signal(signal.SIGCONT)
    env.ended(job_id)
    assert env.row(job_id)["result"] == {"attempt": 2}
    assert env.said("end", f"{job_id} 1") == 0


def test_a_job_that_kills_its_worker_does_not_do_so_for_ever(env: Env) -> None:
    job_id = env.add("die")
    for _ in range(3):
        env.worker().wait(20)
    last = env.worker()
    env.until(lambda: env.in_queue(job_id) == ("failed", 3))
    other = env.add("quick")
    env.ended(other)
    assert last.poll() is None
    assert env.state(job_id) == ("running", 3)  # karta-app's check finds its run gone


@pytest.mark.parametrize("statement", [CLAIM, OURS, COMPLETE], ids=["claim", "ours", "complete"])
@pytest.mark.parametrize("how", ["kill", "freeze", "answer lost"])
def test_hit_right_after_a_statement(env: Env, statement: bytes, how: str) -> None:
    first = env.worker()
    hit = threading.Event()

    def act() -> None:
        if how != "answer lost":
            first.send_signal(signal.SIGKILL if how == "kill" else signal.SIGSTOP)
        hit.set()

    if statement == CLAIM:
        env.door.once(statement, act, answered=how == "freeze")
        job_id = env.add("quick")
    else:
        job_id = env.add("wait:1")
        env.started(job_id)
        env.door.once(statement, act, answered=how == "freeze")
    assert hit.wait(40)
    if how == "kill":
        first.wait()
        env.worker()
    elif how == "freeze":
        time.sleep(3)
        first.send_signal(signal.SIGCONT)
    env.ended(job_id, 40)
    time.sleep(1)
    # The claim alone did not begin it, and after our own record nothing begins it again.
    assert env.state(job_id) == ("succeeded", 1)
    assert env.said("start", job_id) == 1
    assert env.said("discard", job_id) == 0


def test_an_old_attempt_that_wakes_up_writes_nothing(env: Env) -> None:
    first = env.worker(LEASE_MS=3000)
    job_id = env.add("wait:3")
    env.started(job_id)
    first.send_signal(signal.SIGSTOP)
    env.worker(LEASE_MS=3000)
    env.until(lambda: env.said("start", f"{job_id} 2"))
    first.send_signal(signal.SIGCONT)
    env.ended(job_id)
    env.until(lambda: env.said("discard", f"{job_id} 1"))
    assert env.state(job_id) == ("succeeded", 2)
    assert env.row(job_id)["result"] == {"attempt": 2}
    assert env.said("discard", f"{job_id} 2") == 0


def test_a_planned_stop_gives_jobs_back(env: Env) -> None:
    first = env.worker()
    short, long, deaf = env.add("wait:1"), env.add("program:60"), env.add("deaf:60")
    for job_id in (short, long, deaf):
        env.started(job_id)
    began = time.monotonic()
    first.send_signal(signal.SIGTERM)
    assert first.wait(10) == 0
    assert time.monotonic() - began < 9
    assert env.state(short) == ("succeeded", 1)
    for job_id in (long, deaf):
        assert env.state(job_id) == ("running", 1)
        assert env.in_queue(job_id) == ("ready", 1)  # no attempt was spent
    env.worker()
    env.until(lambda: env.said("start", f"{long} 2") and env.said("start", f"{deaf} 2"))


def test_the_time_before_a_planned_stop_counts(env: Env) -> None:
    """Workhorse's limit does; ours has to come before it, or the run would start again."""
    first = env.worker()
    job_id = env.add("wait:60", timeout=25)
    env.started(job_id)
    time.sleep(5)
    first.send_signal(signal.SIGTERM)
    assert first.wait(10) == 0
    env.worker()
    env.ended(job_id, 15)
    time.sleep(6)
    assert env.state(job_id) == ("failed", 2)
    assert env.in_queue(job_id) == ("failed", 1)
    assert env.said("start", job_id) == 2


def test_a_worker_that_gets_its_own_job_again_waits_for_it(env: Env) -> None:
    """Workhorse tells the old attempt nothing, and would run both at once."""
    env.worker(HEARTBEAT_MS=3000)
    job_id = env.add("wait:4")
    env.started(job_id)
    env.q(
        "UPDATE workhorse.task_runtime SET expires_at = clock_timestamp() - interval '1 second' "
        "WHERE task_id = %s::uuid",
        env.row(job_id)["run_id"],
    )
    env.until(lambda: env.in_queue(job_id) == ("active", 2), 15)
    env.ended(job_id)
    time.sleep(1)
    assert env.state(job_id) == ("succeeded", 1)
    assert env.said("start", job_id) == 1


@pytest.mark.parametrize("what", ["lock", "program"])
def test_work_that_lasts_keeps_its_lease(env: Env, what: str) -> None:
    """Many times as long as a heartbeat, while another worker waits for work."""
    env.worker()
    job_id = env.add(f"{what}:6")
    env.started(job_id)
    env.worker()
    env.ended(job_id)
    assert env.state(job_id) == ("succeeded", 1)
    assert env.said("start", job_id) == 1


# --- PostgreSQL is away --------------------------------------------------------------------


@pytest.mark.parametrize("seconds", [3, 30])
def test_an_outage(env: Env, seconds: int) -> None:
    worker = env.worker()
    outlasts, ends_in_it = env.add(f"wait:{seconds + 3}"), env.add("wait:1")
    for job_id in (outlasts, ends_in_it):
        env.started(job_id)
    env.door.shut()
    waits = env.add("quick")
    time.sleep(seconds)
    env.door.open()
    for job_id in (outlasts, ends_in_it, waits):
        env.ended(job_id)
        assert env.state(job_id) == ("succeeded", 1)
        assert env.said("start", job_id) == 1
    assert worker.poll() is None


def test_a_stop_during_an_outage(env: Env) -> None:
    worker = env.worker()
    job_id = env.add("wait:60")
    env.started(job_id)
    env.door.shut()
    worker.send_signal(signal.SIGTERM)
    assert env.exit_of(worker) == 0
    env.door.open()
    env.worker()  # the sweep knows the dead process
    env.until(lambda: env.said("start", f"{job_id} 2"))


def test_a_stop_that_another_thread_hears(env: Env) -> None:
    """Python runs its handler in the main thread, which the signal did not wake."""
    worker = env.worker()
    env.add("term:60")
    assert env.exit_of(worker) == 0


# --- Schedules -------------------------------------------------------------------------------


def test_the_clean_up_has_one_schedule_or_none(env: Env) -> None:
    db = Database(DbSettings(url=env.url))
    found = (
        "SELECT cron_expression, timezone, queue_name, concurrency_key, max_attempts "
        "FROM workhorse.schedule_definition "
        "WHERE namespace = 'karta-worker' AND configured_enabled"
    )

    def start(cron: str | None) -> list[dict[str, Any]]:
        QueueWorker(db, {"cleanup": lambda *_, **__: None}, {"cleanup": cron})._set_schedules()
        return env.q(found)

    try:
        assert start("30 2 * * *") == start("30 2 * * *")
        assert start("0 * * * *") == [
            {
                "cron_expression": "0 * * * *",
                "timezone": "UTC",
                "queue_name": "light",
                "concurrency_key": "cleanup",
                "max_attempts": 1,
            }
        ]
        waits = env.q(
            "SELECT task_id::text AS id FROM workhorse.enqueue_batch_v1(jsonb_build_array("
            "jsonb_build_object('queue', 'light', 'type', 'cleanup', 'payload', '{}'::jsonb)))"
        )[0]["id"]
        env.runs.append(waits)
        assert start(None) == []
        assert env.q(
            "SELECT state FROM workhorse.task_outcome WHERE task_id = %s::uuid", waits
        ) == [{"state": "canceled"}]
    finally:
        start(None)


def test_a_persons_runs_take_turns(env: Env) -> None:
    def add(person: str | None) -> int:
        with psycopg.connect(env.url, row_factory=dict_row) as conn:
            job = {"job_id": str(uuid.uuid4()), "layer_id": str(uuid.uuid4()), "max_zoom": 5}
            run = queue.add_run(conn, "vector_tile_build", job, person)
        env.runs.append(run)
        return int(
            env.q("SELECT priority FROM workhorse.task_runtime WHERE task_id = %s::uuid", run)[0][
                "priority"
            ]
        )

    env.q("DELETE FROM workhorse.task WHERE queue_name = 'heavy'")
    assert [add("ann"), add("ann"), add("ann"), add("bob"), add("bob"), add(None), add("ann")] == [
        *(100, 99, 98, 100, 99, 100, 97)
    ]
