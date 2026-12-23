import socket

import psycopg
import pytest

from karta_worker import startup
from karta_worker.startup import ServiceUnavailable, wait_for, wait_for_services


class Clock:
    def __init__(self) -> None:
        self.t = 0.0

    def now(self) -> float:
        return self.t

    def sleep(self, seconds: float) -> None:
        self.t += seconds


def failing(errors: list[BaseException]):
    def check() -> None:
        if errors:
            raise errors.pop(0)

    return check


def test_waits_until_the_check_passes_and_logs_once(caplog: pytest.LogCaptureFixture) -> None:
    clock = Clock()
    errors: list[BaseException] = [ConnectionRefusedError("refused")] * 3
    caplog.set_level("INFO", logger="karta_worker.startup")
    wait_for(
        "Hatchet",
        failing(list(errors)),
        lambda e: isinstance(e, OSError),
        sleep=clock.sleep,
        now=clock.now,
    )
    messages = [r.getMessage() for r in caplog.records]
    assert messages == ["waiting for Hatchet (refused), up to 120 s", "Hatchet answers"]


def test_gives_up_after_the_timeout() -> None:
    clock = Clock()

    def never() -> None:
        raise ConnectionRefusedError("refused")

    with pytest.raises(ServiceUnavailable, match="did not answer within 20 s"):
        wait_for("Hatchet", never, lambda e: True, timeout=20, sleep=clock.sleep, now=clock.now)
    assert clock.t <= 20


def test_does_not_wait_on_a_final_error() -> None:
    calls = []

    def refused() -> None:
        calls.append(1)
        raise psycopg.OperationalError('password authentication failed for user "karta_worker"')

    with pytest.raises(ServiceUnavailable, match="password authentication failed"):
        wait_for("PostgreSQL", refused, startup._transient_db_error, sleep=lambda s: None)
    assert len(calls) == 1


def test_database_errors() -> None:
    transient = startup._transient_db_error
    assert transient(psycopg.OperationalError("connection refused"))
    assert not transient(psycopg.OperationalError('database "karta" does not exist'))
    assert not transient(ValueError("not a database error"))


def test_addresses() -> None:
    assert startup._host_port("hatchet-lite:7077") == ("hatchet-lite", 7077)
    assert startup._host_port("nonsense") is None
    assert startup._url_host_port("http://hatchet-lite:8888") == ("hatchet-lite", 8888)
    assert startup._url_host_port("https://cloud.example") == ("cloud.example", 443)
    assert startup._url_host_port("") is None


def test_wait_for_services_checks_each_address(monkeypatch: pytest.MonkeyPatch) -> None:
    seen: list[str] = []

    class FakeConnection:
        def __enter__(self) -> FakeConnection:
            seen.append("db")
            return self

        def __exit__(self, *exc: object) -> None:
            pass

    monkeypatch.setattr(startup.Database, "connect", lambda self: FakeConnection())

    class FakeSocket:
        def __enter__(self) -> FakeSocket:
            return self

        def __exit__(self, *exc: object) -> None:
            pass

    def fake_connect(address: tuple[str, int], timeout: float) -> FakeSocket:
        seen.append(f"{address[0]}:{address[1]}")
        return FakeSocket()

    monkeypatch.setattr(socket, "create_connection", fake_connect)
    wait_for_services(
        {
            "KARTA_WORKER_DATABASE_URL": "postgresql://u@db/karta",
            "HATCHET_CLIENT_HOST_PORT": "hatchet-lite:7077",
            "HATCHET_CLIENT_SERVER_URL": "http://hatchet-lite:8888",
        }
    )
    assert seen == ["db", "hatchet-lite:7077", "hatchet-lite:8888"]
