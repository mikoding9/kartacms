"""A worker process for test_queue_integration.py, with one task that does as it is told.

Usage: queue_process.py LOG JSON, where JSON may replace settings of karta_worker.queue and
karta_worker.jobs. What the task does stands in the job's ``message``; what happens is written
to LOG, a line each.
"""

import ctypes
import faulthandler
import json
import logging
import os
import signal
import subprocess
import sys
import threading
import time
from pathlib import Path
from typing import Any

from karta_job_types import NoopJob
from karta_worker import jobs, queue
from karta_worker.db import Database
from karta_worker.job_run import JobRun

LOG, SETTINGS = Path(sys.argv[1]), json.loads(sys.argv[2])


def say(*what: object) -> None:
    with LOG.open("a") as log:
        log.write(" ".join(map(str, what)) + "\n")


class Refused(Exception):
    pass


class Work(JobRun):
    name = "noop"
    error = Refused
    fault = "A fault."
    margin_seconds = 0
    message = ""

    def discard(self) -> None:
        say("discard", self.attempt_name())

    def attempt_name(self) -> str:
        return f"{self.job_id} {self.job.attempt}"

    def work(self, tmp: Path) -> dict[str, Any]:
        say("start", self.attempt_name())
        what, _, seconds = self.message.partition(":")
        end = time.monotonic() + float(seconds or 0)
        if what == "deaf":  # never asks whether to stop
            time.sleep(float(seconds))
        elif what == "lock":  # C code that keeps Python's lock: no other thread runs
            ctypes.PyDLL(None).usleep(int(float(seconds) * 1e6))
        elif what == "refuse":
            raise Refused("No.")
        elif what == "break":
            raise RuntimeError("broken")
        elif what == "die":
            os._exit(9)
        elif what == "term":  # the system may give a signal to any thread, here this one
            signal.pthread_kill(threading.get_ident(), signal.SIGTERM)
        elif what == "program":
            child = subprocess.Popen(["/bin/sleep", seconds], start_new_session=True)  # noqa: S603
            while child.poll() is None:
                time.sleep(0.05)
                if self.should_stop():
                    child.kill()
                    child.wait()
                    self.check_stop()
        while time.monotonic() < end:
            self.check_stop()
            time.sleep(0.05)
        with self.db.transaction() as conn:
            self.job.complete(conn, {"attempt": self.job.attempt})
        say("end", self.attempt_name())
        return {}


def noop(payload: dict[str, Any], **run: Any) -> None:
    job = NoopJob.model_validate(payload)
    work = Work(job.job_id, db=Database.from_env(), **run)
    work.message = job.message or ""
    try:
        say("returned", job.job_id, work.run())
    except Exception as e:
        say("raised", job.job_id, type(e).__name__, e)
        raise


if __name__ == "__main__":
    logging.basicConfig(level="INFO", format="%(asctime)s %(levelname)s %(name)s: %(message)s")
    faulthandler.register(signal.SIGUSR1)  # where each thread is, for a test that fails
    for name, value in SETTINGS.items():
        setattr(jobs if hasattr(jobs, name) else queue, name, value)
    say("process", os.getpid())
    queue.QueueWorker(Database.from_env(), {"noop": noop}, {}).run()
