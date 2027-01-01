"""The links of a run's files: what they give, and how little else."""

from __future__ import annotations

import contextlib
import http.client
import socket
import time
from collections.abc import Iterator
from pathlib import Path
from urllib.parse import urlsplit

import pytest

from karta_worker import tool_files
from karta_worker.tool_files import offered


@pytest.fixture
def files(tmp_path: Path) -> dict[str, Path]:
    found = {name: tmp_path / name for name in ("areas", "grid")}
    for name, path in found.items():
        path.write_bytes(name.encode() * 1000)
    return found


@pytest.fixture
def links(files: dict[str, Path]) -> Iterator[dict[str, str]]:
    with offered("127.0.0.1", files) as links:
        yield links


def ask(url: str, path: str | None = None, method: str = "GET") -> tuple[int, bytes]:
    parts = urlsplit(url)
    connection = http.client.HTTPConnection(parts.hostname or "", parts.port, timeout=5)
    with contextlib.closing(connection):
        connection.request(method, parts.path if path is None else path)
        response = connection.getresponse()
        return response.status, response.read()


def door(url: str) -> tuple[str, int]:
    parts = urlsplit(url)
    return parts.hostname or "", parts.port or 0


def test_a_link_gives_its_file(files: dict[str, Path], links: dict[str, str]) -> None:
    for name, path in files.items():
        assert ask(links[name]) == (200, path.read_bytes())
    # Nobody can guess one, and one says nothing about the other.
    assert all(len(urlsplit(link).path) == 44 for link in links.values())
    assert links["areas"] != links["grid"]


def test_nothing_else_answers(files: dict[str, Path], links: dict[str, str]) -> None:
    link = links["areas"]
    secret = urlsplit(link).path
    for path in (
        "/",
        "/areas",
        f"/{files['areas']}",
        "/../../etc/passwd",
        f"{secret}/",
        f"{secret}?a=1",
        f"{secret}/../{secret}",
        secret[:-1],
        f"{link}",
    ):
        assert ask(link, path)[0] == 404, path
    for method in ("PUT", "POST", "DELETE", "HEAD"):
        assert ask(link, method=method)[0] == 501


def test_a_file_is_given_three_times(links: dict[str, str]) -> None:
    assert [ask(links["areas"])[0] for _ in range(5)] == [200, 200, 200, 429, 429]
    assert ask(links["grid"])[0] == 200


def test_the_door_is_shut_after_the_run(files: dict[str, Path]) -> None:
    with offered("127.0.0.1", files) as links, offered("127.0.0.1", files) as others:
        # Each run has a door of its own, and a link opens only its own.
        assert door(links["areas"]) != door(others["areas"])
        assert ask(others["areas"], urlsplit(links["areas"]).path)[0] == 404
    for link in (links["areas"], others["areas"]):
        with pytest.raises(OSError):
            ask(link)


def test_the_door_is_shut_when_the_run_fails(files: dict[str, Path]) -> None:
    with pytest.raises(KeyError), offered("127.0.0.1", files) as links:
        raise KeyError
    with pytest.raises(OSError):
        ask(links["areas"])


def test_a_slow_reader_does_not_outlive_the_run(tmp_path: Path) -> None:
    large = tmp_path / "large"
    with large.open("wb") as file:
        file.truncate(200 * 1024 * 1024)
    with offered("127.0.0.1", {"large": large}) as links:
        reader = socket.create_connection(door(links["large"]), timeout=5)
        reader.sendall(f"GET {urlsplit(links['large']).path} HTTP/1.1\r\n\r\n".encode())
        assert reader.recv(100).startswith(b"HTTP/1.0 200")
        began = time.monotonic()
    assert time.monotonic() - began < 2
    got = 0
    with reader, contextlib.suppress(OSError):
        while chunk := reader.recv(1024 * 1024):
            got += len(chunk)
    assert got < 200 * 1024 * 1024


def test_silent_connections(files: dict[str, Path], monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(tool_files._Handler, "timeout", 3)

    def answered() -> bool:
        with contextlib.suppress(OSError, http.client.HTTPException):
            return ask(links["areas"])[0] == 200
        return False

    with offered("127.0.0.1", files) as links:
        places = range(tool_files.CONNECTIONS)
        silent = [socket.create_connection(door(links["areas"])) for _ in places]
        # They came first, so they have the places until they are cut.
        assert not answered()
        end = time.monotonic() + 20
        while not answered():
            assert time.monotonic() < end
            time.sleep(0.1)
        for one in silent:
            one.close()


def test_an_address_of_ipv6(files: dict[str, Path]) -> None:
    try:
        with socket.create_server(("::1", 0), family=socket.AF_INET6):
            pass
    except OSError:
        pytest.skip("no IPv6 here")
    with offered("::1", files) as links:
        assert links["areas"].startswith("http://[::1]:")
        assert ask(links["areas"])[0] == 200
