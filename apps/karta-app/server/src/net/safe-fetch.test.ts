import http from "node:http";
import type { AddressInfo, Socket } from "node:net";
import zlib from "node:zlib";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  createSafeFetcher,
  isAllowedAddress,
  resolveRedirect,
  type SafeFetchInternals,
} from "./safe-fetch.js";
import { OutboundError, type OutboundErrorCode, type SafeFetchOptions } from "./types.js";

type Handler = (req: http.IncomingMessage, res: http.ServerResponse) => void;

const routes = new Map<string, Handler>();
let connections = 0;
let requests = 0;
const sockets = new Set<Socket>();
let server: http.Server;
let port: number;
let base: string;

beforeAll(async () => {
  server = http.createServer((req, res) => {
    requests++;
    const handler = routes.get(new URL(req.url ?? "/", "http://x").pathname);
    if (handler) handler(req, res);
    else {
      res.statusCode = 404;
      res.end("not found");
    }
  });
  server.on("connection", (socket) => {
    connections++;
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  port = (server.address() as AddressInfo).port;
  base = `http://127.0.0.1:${port}`;
});

afterAll(async () => {
  for (const s of sockets) s.destroy();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

beforeEach(() => {
  connections = 0;
  requests = 0;
});

function route(path: string, handler: Handler): void {
  routes.set(path, handler);
}

const defaults: SafeFetchOptions = {
  timeoutMs: 500,
  maxBytes: 64 * 1024,
  maxRedirects: 3,
  allowPrivate: true,
  accept: "application/json",
};

function fetcher(overrides: Partial<SafeFetchOptions> = {}, internals?: SafeFetchInternals) {
  return createSafeFetcher({ ...defaults, ...overrides }, internals);
}

async function expectCode(promise: Promise<unknown>, code: OutboundErrorCode): Promise<void> {
  const err = await promise.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(OutboundError);
  expect((err as OutboundError).code).toBe(code);
}

// Routes
route("/json", (req, res) => {
  res.setHeader("content-type", "application/json");
  res.setHeader("x-seen-ua", req.headers["user-agent"] ?? "");
  res.setHeader("x-seen-accept", req.headers.accept ?? "");
  res.end(JSON.stringify({ ok: true }));
});
route("/r1", (_req, res) => {
  res.writeHead(302, { location: "/r2" });
  res.end();
});
route("/r2", (_req, res) => {
  res.writeHead(301, { location: `http://127.0.0.1:${port}/json` });
  res.end();
});
route("/loop", (_req, res) => {
  res.writeHead(307, { location: "/loop" });
  res.end();
});
route("/to-evil", (_req, res) => {
  res.writeHead(302, { location: `http://evil.test:${port}/json` });
  res.end();
});
route("/to-metadata", (_req, res) => {
  res.writeHead(302, { location: "http://169.254.169.254/latest/meta-data/" });
  res.end();
});
route("/to-ftp", (_req, res) => {
  res.writeHead(302, { location: "ftp://example.com/x" });
  res.end();
});
route("/hang", () => {
  // Never answers.
});
route("/trickle", (_req, res) => {
  res.writeHead(200, { "content-type": "text/plain" });
  const timer = setInterval(() => {
    if (res.destroyed) clearInterval(timer);
    else res.write("x");
  }, 30);
  res.on("close", () => clearInterval(timer));
});
route("/big-declared", (_req, res) => {
  res.writeHead(200, { "content-length": String(1024 * 1024) });
  res.write("x".repeat(100));
  // Leaves the rest unsent: the guard must refuse on the header alone.
});
route("/big-chunked", (_req, res) => {
  res.writeHead(200, { "content-type": "text/plain" });
  const chunk = Buffer.alloc(16 * 1024, 120);
  let sent = 0;
  const pump = () => {
    while (sent < 64 && !res.destroyed) {
      sent++;
      if (!res.write(chunk)) {
        res.once("drain", pump);
        return;
      }
    }
    res.end();
  };
  pump();
});
const bomb = zlib.gzipSync(Buffer.alloc(10 * 1024 * 1024, 0));
route("/gzip-bomb", (_req, res) => {
  res.writeHead(200, { "content-encoding": "gzip", "content-length": String(bomb.length) });
  res.end(bomb);
});
route("/gzip-json", (_req, res) => {
  const body = zlib.gzipSync(JSON.stringify({ zipped: true }));
  res.writeHead(200, { "content-encoding": "gzip", "content-type": "application/json" });
  res.end(body);
});
route("/br-json", (_req, res) => {
  const body = zlib.brotliCompressSync(JSON.stringify({ brotli: true }));
  res.writeHead(200, { "content-encoding": "br" });
  res.end(body);
});
route("/bad-gzip", (_req, res) => {
  res.writeHead(200, { "content-encoding": "gzip" });
  res.end("this is not gzip");
});
route("/500", (_req, res) => {
  res.statusCode = 500;
  res.end("boom");
});
route("/not-json", (_req, res) => {
  res.end("{nope");
});

describe("createSafeFetcher: success", () => {
  it("fetches JSON and sends the expected headers", async () => {
    const result = await fetcher().fetchJson(`${base}/json`);
    expect(result).toEqual({ url: `${base}/json`, json: { ok: true } });
    const res = await fetcher().fetch(`${base}/json`);
    expect(res.status).toBe(200);
    expect(res.headers.get("x-seen-ua")).toBe("kartaCMS");
    expect(res.headers.get("x-seen-accept")).toBe("application/json");
    expect(res.headers.get("content-type")).toBe("application/json");
  });

  it("follows redirects within the limit and reports the final URL", async () => {
    const result = await fetcher().fetchJson(`${base}/r1`);
    expect(result).toEqual({ url: `${base}/json`, json: { ok: true } });
  });

  it("decompresses gzip and brotli", async () => {
    expect((await fetcher().fetchJson(`${base}/gzip-json`)).json).toEqual({ zipped: true });
    expect((await fetcher().fetchJson(`${base}/br-json`)).json).toEqual({ brotli: true });
    const res = await fetcher().fetch(`${base}/gzip-json`);
    expect(res.headers.get("content-encoding")).toBeNull();
  });

  it("connects to a resolved name whose address is allowed", async () => {
    const internals: SafeFetchInternals = {
      lookup: async () => [{ address: "127.0.0.1", family: 4 }],
      allowAddress: (a) => a === "127.0.0.1",
    };
    const result = await fetcher({ allowPrivate: false }, internals).fetchJson(
      `http://public.test:${port}/json`,
    );
    expect(result.json).toEqual({ ok: true });
  });
});

describe("createSafeFetcher: address checks", () => {
  const literalForms = [
    "127.0.0.1",
    "127.1",
    "2130706433",
    "0x7f000001",
    "0x7f.1",
    "0177.0.0.1",
    "[::1]",
    "[::ffff:127.0.0.1]",
    "[::ffff:7f00:1]",
    "[64:ff9b::7f00:1]",
    "[::127.0.0.1]",
  ];
  for (const host of literalForms) {
    it(`refuses ${host} without connecting`, async () => {
      await expectCode(
        fetcher({ allowPrivate: false }).fetch(`http://${host}:${port}/json`),
        "blocked_address",
      );
      expect(connections).toBe(0);
      expect(requests).toBe(0);
    });
  }

  it("refuses localhost through DNS without connecting", async () => {
    await expectCode(
      fetcher({ allowPrivate: false }).fetch(`http://localhost:${port}/json`),
      "blocked_address",
    );
    expect(connections).toBe(0);
  });

  it("refuses a name if any of its addresses is private", async () => {
    const internals: SafeFetchInternals = {
      lookup: async () => [
        { address: "93.184.216.34", family: 4 },
        { address: "10.0.0.1", family: 4 },
      ],
    };
    await expectCode(
      fetcher({ allowPrivate: false }, internals).fetch("http://mixed.test/"),
      "blocked_address",
    );
  });

  it("refuses cloud metadata even with allowPrivate", async () => {
    const f = fetcher({ allowPrivate: true, timeoutMs: 200 });
    await expectCode(f.fetch("http://169.254.169.254/latest/meta-data/"), "blocked_address");
    await expectCode(f.fetch("http://[fd00:ec2::254]/"), "blocked_address");
    await expectCode(f.fetch("http://[::ffff:169.254.169.254]/"), "blocked_address");
    const internals: SafeFetchInternals = {
      lookup: async () => [{ address: "169.254.169.254", family: 4 }],
    };
    await expectCode(
      fetcher({ allowPrivate: true }, internals).fetch("http://metadata.test/"),
      "blocked_address",
    );
  });

  it("refuses a redirect from an allowed host to a blocked one", async () => {
    const internals: SafeFetchInternals = {
      lookup: async (host) =>
        host === "evil.test"
          ? [{ address: "10.0.0.1", family: 4 }]
          : [{ address: "127.0.0.1", family: 4 }],
      allowAddress: (a) => a === "127.0.0.1",
    };
    const f = fetcher({ allowPrivate: false }, internals);
    await expectCode(f.fetch(`http://public.test:${port}/to-evil`), "blocked_address");
    expect(requests).toBe(1);
    await expectCode(f.fetch(`http://public.test:${port}/to-metadata`), "blocked_address");
  });
});

describe("isAllowedAddress", () => {
  it("classifies addresses", () => {
    for (const a of [
      "0.0.0.0",
      "10.1.2.3",
      "100.64.0.1",
      "127.0.0.1",
      "169.254.1.1",
      "172.16.0.1",
      "172.31.255.255",
      "192.0.0.1",
      "192.0.2.1",
      "192.168.1.1",
      "198.18.0.1",
      "198.51.100.1",
      "203.0.113.1",
      "224.0.0.1",
      "240.0.0.1",
      "255.255.255.255",
      "::",
      "::1",
      "::ffff:10.0.0.1",
      "64:ff9b::a00:1",
      "2002:a00:1::",
      "fc00::1",
      "fd12::1",
      "fe80::1",
      "fe80::1%en0",
      "ff02::1",
      "2001:db8::1",
      "100::1",
      "not-an-ip",
    ]) {
      expect(isAllowedAddress(a, false), a).toBe(false);
    }
    for (const a of [
      "93.184.216.34",
      "8.8.8.8",
      "172.32.0.1",
      "2606:4700::1111",
      "::ffff:8.8.8.8",
    ]) {
      expect(isAllowedAddress(a, false), a).toBe(true);
    }
    expect(isAllowedAddress("10.0.0.1", true)).toBe(true);
    expect(isAllowedAddress("::1", true)).toBe(true);
    expect(isAllowedAddress("169.254.169.254", true)).toBe(false);
    expect(isAllowedAddress("fd00:ec2::254", true)).toBe(false);
  });
});

describe("createSafeFetcher: URL checks", () => {
  it("refuses credentials, other schemes and garbage", async () => {
    const f = fetcher();
    await expectCode(f.fetch(`http://user:pass@127.0.0.1:${port}/json`), "bad_url");
    await expectCode(f.fetch(`http://user@127.0.0.1:${port}/json`), "bad_url");
    await expectCode(f.fetch("ftp://example.com/file"), "bad_url");
    await expectCode(f.fetch("file:///etc/passwd"), "bad_url");
    await expectCode(f.fetch("not a url"), "bad_url");
    expect(requests).toBe(0);
  });

  it("refuses a redirect to another scheme", async () => {
    await expectCode(fetcher().fetch(`${base}/to-ftp`), "bad_url");
  });

  it("refuses an https to http downgrade", () => {
    const from = new URL("https://a.example/style.json");
    expect(() => resolveRedirect(from, "http://a.example/other")).toThrow(OutboundError);
    try {
      resolveRedirect(from, "http://a.example/other");
    } catch (e) {
      expect((e as OutboundError).code).toBe("bad_url");
    }
    expect(resolveRedirect(from, "/x").href).toBe("https://a.example/x");
    expect(resolveRedirect(new URL("http://a.example/"), "https://b.example/").href).toBe(
      "https://b.example/",
    );
  });
});

describe("createSafeFetcher: limits", () => {
  it("stops a redirect loop", async () => {
    await expectCode(fetcher({ maxRedirects: 3 }).fetch(`${base}/loop`), "too_many_redirects");
    expect(requests).toBe(4);
  });

  it("refuses any redirect when maxRedirects is 0", async () => {
    await expectCode(fetcher({ maxRedirects: 0 }).fetch(`${base}/r1`), "too_many_redirects");
  });

  it("times out on a server that never answers", async () => {
    const start = Date.now();
    await expectCode(fetcher({ timeoutMs: 200 }).fetch(`${base}/hang`), "timeout");
    expect(Date.now() - start).toBeLessThan(1000);
  });

  it("times out on a body that trickles", async () => {
    await expectCode(fetcher({ timeoutMs: 250 }).fetch(`${base}/trickle`), "timeout");
  });

  it("refuses a declared Content-Length over the limit", async () => {
    await expectCode(fetcher({ maxBytes: 1000 }).fetch(`${base}/big-declared`), "too_large");
  });

  it("refuses a chunked body over the limit", async () => {
    await expectCode(fetcher({ maxBytes: 100 * 1024 }).fetch(`${base}/big-chunked`), "too_large");
  });

  it("counts decompressed bytes (gzip bomb)", async () => {
    expect(bomb.length).toBeLessThan(64 * 1024);
    await expectCode(fetcher({ maxBytes: 64 * 1024 }).fetch(`${base}/gzip-bomb`), "too_large");
  });
});

describe("createSafeFetcher: responses", () => {
  it("reports a non-2xx status", async () => {
    const err = await fetcher()
      .fetch(`${base}/500`)
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(OutboundError);
    expect((err as OutboundError).code).toBe("bad_status");
    expect((err as OutboundError).message).toContain("500");
    await expectCode(fetcher().fetch(`${base}/missing`), "bad_status");
  });

  it("reports invalid JSON as bad_body", async () => {
    await expectCode(fetcher().fetchJson(`${base}/not-json`), "bad_body");
  });

  it("reports a corrupt gzip body as bad_body", async () => {
    await expectCode(fetcher().fetch(`${base}/bad-gzip`), "bad_body");
  });

  it("reports a refused connection as network", async () => {
    const closed = http.createServer();
    await new Promise<void>((resolve) => closed.listen(0, "127.0.0.1", resolve));
    const closedPort = (closed.address() as AddressInfo).port;
    await new Promise<void>((resolve) => closed.close(() => resolve()));
    await expectCode(fetcher().fetch(`http://127.0.0.1:${closedPort}/`), "network");
  });

  it("reports an unresolvable name as network", async () => {
    const internals: SafeFetchInternals = {
      lookup: async () => {
        throw Object.assign(new Error("not found"), { code: "ENOTFOUND" });
      },
    };
    await expectCode(fetcher({}, internals).fetch("http://nowhere.test/"), "network");
  });
});
