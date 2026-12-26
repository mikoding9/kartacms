import socket
from types import SimpleNamespace
from typing import cast

import psycopg
import pytest

from karta_worker import startup
from karta_worker.startup import (
    ExampleSecrets,
    ServiceUnavailable,
    check_storage,
    refuse_example_secrets,
    wait_for,
    wait_for_services,
)
from karta_worker.storage import Storage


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


EXAMPLES = {
    "KARTA_WORKER_DATABASE_URL": "postgresql://karta_worker:change-me-worker@postgres:5432/karta",
    "KARTA_STORAGE_SECRET_KEY": "change-me-storage-worker",
}
PUBLIC = "https://maps.example.org"


@pytest.mark.parametrize(
    "url",
    ["http://localhost:5173", "http://app.localhost", "http://127.8.0.1", "http://[::1]:3000"],
)
def test_example_secrets_are_fine_on_this_machine(url: str) -> None:
    refuse_example_secrets({**EXAMPLES, "KARTA_PUBLIC_APP_URL": url})


@pytest.mark.parametrize(
    "where",
    [
        {"KARTA_PUBLIC_APP_URL": PUBLIC},
        {"KARTA_PUBLIC_APP_URL": "http://192.168.1.20"},
        {"KARTA_PUBLIC_APP_URL": "http://localhost.example.org"},
        {"KARTA_PUBLIC_APP_URL": "http://localhost@maps.example.org"},
        # Compose files from before: the worker knows only the storage's address.
        {"KARTA_PUBLIC_STORAGE_URL": "https://files.example.org"},
        {"KARTA_PUBLIC_APP_URL": "", "KARTA_PUBLIC_STORAGE_URL": "https://files.example.org"},
    ],
)
def test_example_secrets_stop_the_start_elsewhere(where: dict[str, str]) -> None:
    with pytest.raises(ExampleSecrets) as error:
        refuse_example_secrets({**EXAMPLES, **where})
    message = str(error.value)
    for name in (*EXAMPLES, "KARTA_WORKER_DB_PASSWORD", "KARTA_WORKER_STORAGE_SECRET_KEY"):
        assert name in message
    assert "change-me" not in message


def test_only_example_secrets_stop_the_start() -> None:
    url = "postgresql://karta_worker:{}@db.example.org/karta"
    env = {"KARTA_PUBLIC_APP_URL": PUBLIC, "KARTA_STORAGE_SECRET_KEY": "s3cret"}
    refuse_example_secrets({**env, "KARTA_WORKER_DATABASE_URL": url.format("pw")})
    with pytest.raises(ExampleSecrets, match="KARTA_WORKER_DATABASE_URL"):
        refuse_example_secrets(
            {**env, "KARTA_WORKER_DATABASE_URL": url.format("change%2Dme-worker")}
        )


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


class FakeStorage:
    settings = SimpleNamespace(endpoint="http://rustfs:9000")

    def __init__(self, *answers: list[str]) -> None:
        self.answers = list(answers)

    def refusals(self) -> list[str]:
        return self.answers.pop(0)


def test_check_storage_tries_again_then_says_what_is_missing(
    caplog: pytest.LogCaptureFixture,
) -> None:
    caplog.set_level("INFO", logger="karta_worker.startup")
    slept: list[float] = []

    def check(*answers: list[str]) -> bool:
        return check_storage(
            cast(Storage, FakeStorage(*answers)),
            reach=lambda: None,
            tries=2,
            sleep=slept.append,
        )

    # The key was still in the making.
    assert check(["write builds/"], [])
    assert slept == [5]
    assert not [r for r in caplog.records if r.levelname == "ERROR"]

    assert not check(["write builds/"], ["write builds/"])
    [error] = [r for r in caplog.records if r.levelname == "ERROR"]
    assert "write builds/" in error.getMessage()
    assert "KARTA_WORKER_STORAGE_ACCESS_KEY" in error.getMessage()


def test_check_storage_never_raises(caplog: pytest.LogCaptureFixture) -> None:
    def unreachable() -> None:
        raise ConnectionRefusedError("refused")

    fake = cast(Storage, FakeStorage())
    assert not check_storage(fake, reach=unreachable, tries=2, sleep=lambda _: None)
    assert "storage can't be used" in caplog.text
