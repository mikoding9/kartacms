"""Database settings, tool environments and the subprocess runner (no GDAL needed)."""

import sys
from typing import Any

import pytest
from psycopg.conninfo import conninfo_to_dict

from karta_worker import db as db_module
from karta_worker import gdal
from karta_worker.db import Database, DbConfigError, DbSettings
from karta_worker.storage import Storage, StorageSettings

URL = "postgresql://karta_worker:s3cret@postgres:5432/karta"


def test_db_settings_from_env() -> None:
    s = DbSettings.from_env({"KARTA_WORKER_DATABASE_URL": URL})
    assert (s.statement_timeout, s.load_statement_timeout, s.data_schema) == (
        "30s",
        "1h",
        "karta_data",
    )
    assert "s3cret" not in repr(s)


def test_db_settings_fall_back_to_the_app_url() -> None:
    assert DbSettings.from_env({"KARTA_DATABASE_URL": URL}).url == URL


@pytest.mark.parametrize(
    "env",
    [
        {},
        {"KARTA_WORKER_DATABASE_URL": URL, "KARTA_DB_STATEMENT_TIMEOUT": "30 seconds"},
        {"KARTA_WORKER_DATABASE_URL": URL, "KARTA_DB_LOAD_STATEMENT_TIMEOUT": "-1"},
        {"KARTA_WORKER_DATABASE_URL": URL, "KARTA_DATA_SCHEMA": 'x"; drop'},
    ],
)
def test_db_settings_refuse_bad_values(env: dict[str, str]) -> None:
    with pytest.raises(DbConfigError):
        DbSettings.from_env(env)


def test_a_quick_connection_gives_up_soon(monkeypatch: pytest.MonkeyPatch) -> None:
    opened: list[dict[str, Any]] = []
    monkeypatch.setattr(
        db_module.psycopg, "connect", lambda info, **_: opened.append(conninfo_to_dict(info))
    )
    db = Database(DbSettings(url=URL + "?connect_timeout=60"))
    db.connect()
    db.connect(quick=True)
    assert [(o["connect_timeout"], o["options"]) for o in opened] == [
        ("60", "-c statement_timeout=30s"),
        ("10", "-c statement_timeout=10s"),
    ]


def test_libpq_for_tools_keeps_the_password_off_the_command_line() -> None:
    db = Database(
        DbSettings.from_env(
            {"KARTA_WORKER_DATABASE_URL": URL, "KARTA_DB_LOAD_STATEMENT_TIMEOUT": "2h"}
        )
    )
    conninfo, env = db.libpq_for_tools()
    assert "s3cret" not in conninfo
    assert "host=postgres" in conninfo
    assert "dbname=karta" in conninfo
    assert env["PGPASSWORD"] == "s3cret"
    assert env["PGOPTIONS"] == "-c statement_timeout=2h"


def test_libpq_for_tools_keeps_existing_options() -> None:
    db = Database(DbSettings(url=URL + "?options=-c%20search_path%3Dx"))
    _, env = db.libpq_for_tools()
    assert env["PGOPTIONS"] == "-c search_path=x -c statement_timeout=1h"


STORAGE_ENV = {
    "KARTA_STORAGE_ENDPOINT": "http://rustfs:9000",
    "KARTA_STORAGE_BUCKET": "karta",
    "KARTA_STORAGE_PREFIX": "dev",
    "KARTA_STORAGE_ACCESS_KEY": "AKIA",
    "KARTA_STORAGE_SECRET_KEY": "very-secret",
    "KARTA_PUBLIC_STORAGE_URL": "http://localhost:9000",
}


def test_hardened_read_config() -> None:
    storage = Storage(StorageSettings.from_env(STORAGE_ENV))
    path = storage.vsis3_path("uploads/a.gpkg")
    config = gdal.hardened_read_config(storage, path)
    assert config["CPL_VSIL_CURL_ALLOWED_FILENAME"] == "/vsis3/karta/dev/uploads/a.gpkg"
    assert config["GDAL_DISABLE_READDIR_ON_OPEN"] == "EMPTY_DIR"
    assert config["OGR_SQLITE_ALLOW_EXTERNAL_ACCESS"] == "NO"
    assert config["GDAL_ALLOW_REMOTE_RESOURCE_TO_ACCESS_LOCAL_FILE"] == "NO"
    with pytest.raises(ValueError, match="vsis3"):
        gdal.hardened_read_config(storage, "/etc/passwd")

    args = gdal.config_args(config)
    assert "very-secret" not in args
    assert "AWS_SECRET_ACCESS_KEY" not in args
    assert args[args.index("AWS_S3_ENDPOINT") + 1] == "rustfs:9000"

    env = gdal.tool_environment(
        config,
        {"PGPASSWORD": "pw"},
        base={"PATH": "/bin", "KARTA_TOKEN": "t", "KARTA_X": "y", "AWS_PROFILE": "p"},
    )
    assert env == {
        "PATH": "/bin",
        "AWS_ACCESS_KEY_ID": "AKIA",
        "AWS_SECRET_ACCESS_KEY": "very-secret",
        "AWS_SESSION_TOKEN": "",
        "PGPASSWORD": "pw",
    }


@pytest.mark.parametrize(
    ("chunks", "expected"),
    [
        (["0...10...20"], 0.1),
        (["0...10...2", "0...30.."], 0.2),
        (["0...10...20...30...40...50...60...70...80...90...100 - done.\n"], 1.0),
        (["nothing here"], None),
        (["0.", "..1", "0...5", "0..."], 0.5),
    ],
)
def test_progress_parser(chunks: list[str], expected: float | None) -> None:
    parser = gdal.ProgressParser()
    value = None
    for chunk in chunks:
        value = parser.feed(chunk)
    assert value == expected


PY = sys.executable


def test_run_tool_reports_progress_and_output() -> None:
    seen: list[float] = []
    script = (
        "import sys,time\n"
        "for t in ('0...','10...','50...','100 - done.'):\n"
        "    sys.stdout.write(t); sys.stdout.flush(); time.sleep(0.05)\n"
        "sys.stderr.write('note')\n"
    )
    result = gdal.run_tool(
        [PY, "-c", script], env={}, timeout=10, on_progress=seen.append, poll=0.02
    )
    assert result.returncode == 0
    assert result.stderr == "note"
    assert seen[-1] == 1.0
    assert seen == sorted(seen)


def test_run_tool_keeps_a_character_that_comes_in_two_reads() -> None:
    script = "import sys; sys.stdout.buffer.write(('x' + 'é' * 20_000).encode())"
    result = gdal.run_tool([PY, "-c", script], env={}, timeout=10, poll=0.02)
    assert result.stdout == "x" + "é" * 20_000


def test_run_tool_raises_on_failure() -> None:
    with pytest.raises(gdal.ToolFailed) as e:
        gdal.run_tool(
            [PY, "-c", "import sys; sys.stderr.write('ERROR 1: bad'); sys.exit(3)"],
            env={},
            timeout=10,
        )
    assert e.value.result.returncode == 3
    assert "bad" in e.value.result.stderr


def test_run_tool_stops_a_tool_that_says_too_much(monkeypatch: pytest.MonkeyPatch) -> None:
    """What a tool prints about a file is as long as the file makes it."""
    monkeypatch.setattr(gdal, "STDOUT_LIMIT", 100_000)
    result = gdal.run_tool([PY, "-c", "print('x' * 90_000)"], env={}, timeout=10, poll=0.02)
    assert len(result.stdout) == 90_001
    for ending in ("", "; import time; sys.stdout.flush(); time.sleep(30)"):
        script = "import sys; sys.stdout.write('x' * 200_000)" + ending
        with pytest.raises(gdal.ToolFailed) as e:
            gdal.run_tool([PY, "-c", script], env={}, timeout=10, poll=0.02)
        assert "describe" in e.value.result.stderr
        assert e.value.result.stdout == ""


def test_run_tool_times_out() -> None:
    with pytest.raises(gdal.ToolTimeout):
        gdal.run_tool([PY, "-c", "import time; time.sleep(30)"], env={}, timeout=0.5, poll=0.05)


def test_run_tool_stops_when_asked() -> None:
    calls = []

    def stop() -> bool:
        calls.append(1)
        return len(calls) > 2

    with pytest.raises(gdal.ToolCancelled):
        gdal.run_tool(
            [PY, "-c", "import time; time.sleep(30)"],
            env={},
            timeout=20,
            should_stop=stop,
            poll=0.05,
        )
