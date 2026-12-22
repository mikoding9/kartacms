"""A stand-in SMTP server for the smoke test's email checks (M18).

Usage: python3 -I smtp-stub.py <bind address> <port> <directory>
Every message it accepts is written to <directory> as <n>.eml, with the
envelope recipients on its first line ("X-Smoke-Rcpt: a@b, c@d"). It speaks
just enough SMTP for one client at a time: EHLO/HELO, MAIL, RCPT, DATA, RSET,
NOOP and QUIT. No TLS, no AUTH: the server under test must use a plain
smtp:// URL without a user.
"""

import os
import socketserver
import sys
import threading

lock = threading.Lock()
count = 0


class Handler(socketserver.StreamRequestHandler):
    def reply(self, line: str) -> None:
        self.wfile.write((line + "\r\n").encode())
        self.wfile.flush()

    def handle(self) -> None:
        global count
        self.reply("220 smtp-stub ready")
        rcpt: list[str] = []
        while True:
            raw = self.rfile.readline(4096)
            if not raw:
                return
            line = raw.decode("utf-8", "replace").rstrip("\r\n")
            verb = line[:4].upper()
            if verb == "EHLO":
                self.reply("250-smtp-stub")
                self.reply("250-8BITMIME")
                self.reply("250 SMTPUTF8")
            elif verb == "HELO":
                self.reply("250 smtp-stub")
            elif verb == "MAIL":
                rcpt = []
                self.reply("250 OK")
            elif verb == "RCPT":
                address = line.split(":", 1)[-1].strip().split(" ")[0].strip("<>")
                rcpt.append(address)
                self.reply("250 OK")
            elif verb == "DATA":
                self.reply("354 End data with <CR><LF>.<CR><LF>")
                lines: list[bytes] = []
                while True:
                    data = self.rfile.readline(1 << 20)
                    if not data or data in (b".\r\n", b".\n"):
                        break
                    lines.append(data[1:] if data.startswith(b"..") else data)
                with lock:
                    count += 1
                    path = os.path.join(sys.argv[3], f"{count}.eml")
                with open(path + ".part", "wb") as f:
                    f.write(f"X-Smoke-Rcpt: {', '.join(rcpt)}\r\n".encode())
                    f.writelines(lines)
                os.replace(path + ".part", path)
                rcpt = []
                self.reply("250 OK: queued")
            elif verb == "RSET":
                rcpt = []
                self.reply("250 OK")
            elif verb == "NOOP":
                self.reply("250 OK")
            elif verb == "QUIT":
                self.reply("221 Bye")
                return
            else:
                self.reply("502 Command not implemented")


class Server(socketserver.ThreadingTCPServer):
    allow_reuse_address = True
    daemon_threads = True


if __name__ == "__main__":
    bind, port, directory = sys.argv[1], int(sys.argv[2]), sys.argv[3]
    os.makedirs(directory, exist_ok=True)
    with Server((bind, port), Handler) as server:
        server.serve_forever()
