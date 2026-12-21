"""A stand-in remote tile server for the smoke test's remote-layer checks (M10).

Usage: python3 -I remote-stub.py <bind address> <port file>
The expected secret is read from the environment (SMOKE_STUB_SECRET), never
from the command line. The chosen port is written to <port file>.

- GET /open/{z}/{x}/{y}.png        a PNG tile, no checks
- GET /secret/{z}/{x}/{y}.png      a PNG tile only with header X-Smoke-Key and
                                    query k both equal to the secret; else 403
- GET /log                         one line per request seen so far (path and
                                    query only, never headers), for the checks
"""

import base64
import os
import sys
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlsplit

PNG = base64.b64decode(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=="
)
SECRET = os.environ.get("SMOKE_STUB_SECRET", "")
seen: list[str] = []


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *args):  # quiet
        pass

    def _send(self, status: int, body: bytes, ctype: str) -> None:
        self.send_response(status)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "max-age=600")
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self) -> None:
        parts = urlsplit(self.path)
        if parts.path == "/log":
            self._send(200, "\n".join(seen).encode(), "text/plain")
            return
        # Record the path and the query names only: values may hold the secret.
        names = ",".join(sorted(parse_qs(parts.query, keep_blank_values=True)))
        seen.append(f"{parts.path}?{names}")
        segs = parts.path.strip("/").split("/")
        if len(segs) != 4 or not segs[3].endswith(".png"):
            self._send(404, b"not found", "text/plain")
            return
        if segs[0] == "open":
            self._send(200, PNG, "image/png")
        elif segs[0] == "secret":
            key = self.headers.get("X-Smoke-Key", "")
            k = parse_qs(parts.query).get("k", [""])[0]
            if SECRET and key == SECRET and k == SECRET:
                self._send(200, PNG, "image/png")
            else:
                self._send(403, b"forbidden", "text/plain")
        else:
            self._send(404, b"not found", "text/plain")


def main() -> None:
    bind, port_file = sys.argv[1], sys.argv[2]
    server = ThreadingHTTPServer((bind, 0), Handler)
    with open(port_file, "w", encoding="utf-8") as f:
        f.write(str(server.server_address[1]))
    server.serve_forever()


if __name__ == "__main__":
    main()
