"""Offers the files of one run to one custom tool, by link (D-266, experimental).

A process of OGC API - Processes gets a large file as a link. So for each run the worker
listens at a free port of the address it calls the tool from, in the network that it shares
with that tool only. A link has 256 random bits and works for this run. Nothing else answers
there, and when the run ends the listener is gone.
"""

from __future__ import annotations

import contextlib
import secrets
import socket
import threading
from collections.abc import Iterator, Mapping
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler
from pathlib import Path
from socketserver import ThreadingTCPServer

__all__ = ["offered"]

CONNECTIONS = 4
"""At once. A tool that opens more finds the door closed, and spoils only its own run."""
SILENT_SECONDS = 10.0
TIMES = 3
"""How often a tool may fetch each file: again when a connection breaks, not for ever."""


# Not http.server's own class: that one asks DNS for this machine's name first, which can
# take long in a network without a way out.
class _Offer(ThreadingTCPServer):
    daemon_threads = True
    block_on_close = False
    request_queue_size = 8

    def __init__(self, address: str, files: Mapping[str, Path]) -> None:
        self.address_family = socket.AF_INET6 if ":" in address else socket.AF_INET
        self.paths = {f"/{secrets.token_urlsafe(32)}": path for path in files.values()}
        self._left = dict.fromkeys(self.paths, TIMES)
        self._lock = threading.Lock()
        self._places = threading.BoundedSemaphore(CONNECTIONS)
        self._open: set[socket.socket] = set()
        super().__init__((address, 0), _Handler)
        host = f"[{address}]" if ":" in address else address
        self.links = {
            name: f"http://{host}:{self.server_address[1]}{path}"
            for name, path in zip(files, self.paths, strict=True)
        }

    def may_send(self, path: str) -> bool:
        with self._lock:
            self._left[path] -= 1
            return self._left[path] >= 0

    def process_request(self, request: socket.socket, client_address: object) -> None:
        if not self._places.acquire(blocking=False):
            self.shutdown_request(request)
            return
        with self._lock:
            self._open.add(request)
        super().process_request(request, client_address)

    def process_request_thread(self, request: socket.socket, client_address: object) -> None:
        try:
            super().process_request_thread(request, client_address)
        finally:
            with self._lock:
                self._open.discard(request)
            self._places.release()

    def handle_error(self, request: object, client_address: object) -> None:
        """A tool that hangs up is no news: its run says what went wrong."""

    def close(self) -> None:
        self.shutdown()
        self.server_close()
        with self._lock:
            for one in self._open:
                with contextlib.suppress(OSError):
                    one.shutdown(socket.SHUT_RDWR)


class _Handler(BaseHTTPRequestHandler):
    server: _Offer
    timeout = SILENT_SECONDS
    server_version = "karta-worker"
    sys_version = ""

    def do_GET(self) -> None:
        path = self.server.paths.get(self.path)
        if path is None:
            self._refuse(HTTPStatus.NOT_FOUND)
        elif not self.server.may_send(self.path):
            self._refuse(HTTPStatus.TOO_MANY_REQUESTS)
        else:
            with path.open("rb") as file:
                self.send_response(HTTPStatus.OK)
                self.send_header("Content-Type", "application/octet-stream")
                self.send_header("Content-Length", str(path.stat().st_size))
                self.end_headers()
                self.connection.sendfile(file)

    def _refuse(self, status: HTTPStatus) -> None:
        self.send_response(status)
        self.send_header("Content-Length", "0")
        self.end_headers()

    def log_message(self, format: str, *args: object) -> None:
        """Nothing: a link is a secret."""


@contextlib.contextmanager
def offered(address: str, files: Mapping[str, Path]) -> Iterator[dict[str, str]]:
    """The links of the files, by their names; they work inside this block only."""
    offer = _Offer(address, files)
    threading.Thread(
        target=offer.serve_forever, kwargs={"poll_interval": 0.1}, name="tool files", daemon=True
    ).start()
    try:
        yield offer.links
    finally:
        offer.close()
