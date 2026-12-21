/**
 * The guard's additions for remote layers (D-092, D-094): per-request headers
 * and ranges, and the proxy fetcher with its pool, allowlist and limits.
 */
import http from "node:http";
import type { AddressInfo, Socket } from "node:net";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { NO_PRIVATE, parseAllowPrivate } from "./addresses.js";
import {
  createProxyFetcher,
  createSafeFetcher,
  type HostResolver,
  isAllowedHeaderName,
  isAllowedHeaderValue,
  type ProxyFetchOptions,
} from "./safe-fetch.js";
import { OutboundError, type OutboundErrorCode } from "./types.js";

type Handler = (req: http.IncomingMessage, res: http.ServerResponse) => void;
const routes = new Map<string, Handler>();
const seen: http.IncomingHttpHeaders[] = [];
let connections = 0;
let lookups = 0;
const sockets = new Set<Socket>();
let server: http.Server;
let port: number;

beforeAll(async () => {
  server = http.createServer((req, res) => {
    seen.push(req.headers);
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
});

afterAll(async () => {
  for (const s of sockets) s.destroy();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

beforeEach(() => {
  seen.length = 0;
  connections = 0;
  lookups = 0;
});

const FILE = Buffer.from(Array.from({ length: 1000 }, (_, i) => i % 256));

routes.set("/echo", (_req, res) => {
  res.setHeader("content-type", "image/png");
  res.end("png");
});
routes.set("/file", (req, res) => {
  const m = /^bytes=(\d+)-(\d+)$/.exec(req.headers.range ?? "");
  if (!m) {
    res.end(FILE);
    return;
  }
  const start = Number(m[1]);
  const end = Math.min(Number(m[2]), FILE.length - 1);
  res.writeHead(206, { "content-range": `bytes ${start}-${end}/${FILE.length}` });
  res.end(FILE.subarray(start, end + 1));
});
routes.set("/no-ranges", (_req, res) => {
  res.end(FILE);
});
routes.set("/wrong-range", (_req, res) => {
  res.writeHead(206, { "content-range": `bytes 0-9/${FILE.length}` });
  res.end(FILE.subarray(0, 10));
});
routes.set("/same-origin-redirect", (_req, res) => {
  res.writeHead(302, { location: "/echo" });
  res.end();
});
routes.set("/cross-origin-redirect", (_req, res) => {
  res.writeHead(302, { location: `http://other.test:${port}/echo` });
  res.end();
});
routes.set("/to-private", (_req, res) => {
  res.writeHead(302, { location: `http://10.0.0.1:${port}/echo` });
  res.end();
});
routes.set("/to-internal-name", (_req, res) => {
  res.writeHead(302, { location: `http://internal.test:${port}/echo` });
  res.end();
});
routes.set("/slow", (_req, res) => {
  setTimeout(() => res.end("slow"), 150);
});
routes.set("/404", (_req, res) => {
  res.statusCode = 404;
  res.end("nope");
});
routes.set("/big", (_req, res) => {
  res.end(Buffer.alloc(4096, 1));
});

/** Every name resolves to the stub on 127.0.0.1, except internal.test → 10.0.0.1 and metadata. */
const resolver: HostResolver = async (host) => {
  lookups++;
  if (host === "internal.test") return [{ address: "10.0.0.1", family: 4 }];
  if (host === "metadata.test") return [{ address: "169.254.169.254", family: 4 }];
  return [{ address: "127.0.0.1", family: 4 }];
};

function proxy(overrides: Partial<ProxyFetchOptions> = {}) {
  return createProxyFetcher(
    {
      timeoutMs: 1000,
      maxBytes: 64 * 1024,
      allowPrivate: parseAllowPrivate("stub.test, other.test"),
      maxInFlight: 4,
      queue: 4,
      queueTimeoutMs: 500,
      ...overrides,
    },
    { lookup: resolver },
  );
}

async function codeOf(p: Promise<unknown>): Promise<OutboundErrorCode | "ok"> {
  return p.then(
    () => "ok" as const,
    (e: unknown) => {
      if (!(e instanceof OutboundError)) throw e;
      return e.code;
    },
  );
}

describe("header checks", () => {
  it("allows ordinary header names and refuses the guard's own and hop-by-hop ones", () => {
    for (const ok of ["Authorization", "X-Api-Key", "Referer", "user-agent", "Accept"]) {
      expect(isAllowedHeaderName(ok), ok).toBe(true);
    }
    for (const bad of [
      "Host",
      "content-length",
      "Connection",
      "Transfer-Encoding",
      "Cookie",
      "Keep-Alive",
      "Proxy-Authorization",
      "TE",
      "Trailer",
      "Upgrade",
      "Range",
      "Accept-Encoding",
      "Expect",
      "",
      "Bad Name",
      "X:Y",
      "X\r\nY",
      "Ä",
    ]) {
      expect(isAllowedHeaderName(bad), bad).toBe(false);
    }
  });

  it("refuses CR, LF and other control characters in values", () => {
    expect(isAllowedHeaderValue("Bearer abc\tdef")).toBe(true);
    for (const bad of [
      "a\r\nX-Evil: 1",
      "a\nb",
      "a\rb",
      "a\u0000b",
      "a\u007fb",
      "x".repeat(9000),
    ]) {
      expect(isAllowedHeaderValue(bad), JSON.stringify(bad)).toBe(false);
    }
  });

  it("refuses a bad header before connecting, without echoing it", async () => {
    const f = proxy();
    for (const headers of [{ Host: "evil.test" }, { "X-Key": "a\r\nInjected: 1" }]) {
      const err = await f.fetch(`http://stub.test:${port}/echo`, { headers }).catch((e) => e);
      expect(err).toBeInstanceOf(OutboundError);
      expect((err as OutboundError).code).toBe("bad_header");
      expect((err as Error).message).not.toMatch(/evil|Injected/);
    }
    expect(connections).toBe(0);
    f.close();
  });
});

describe("per-request options", () => {
  it("sends the caller's headers and Accept", async () => {
    const f = proxy();
    await f.fetch(`http://stub.test:${port}/echo`, {
      headers: { Authorization: "Bearer tok", "X-Api-Key": "k" },
      accept: "image/*",
    });
    expect(seen[0]).toMatchObject({
      authorization: "Bearer tok",
      "x-api-key": "k",
      accept: "image/*",
      "user-agent": "kartaCMS",
    });
    f.close();
  });

  it("keeps the headers on a same-origin redirect and drops them on a cross-origin one", async () => {
    const f = proxy();
    await f.fetch(`http://stub.test:${port}/same-origin-redirect`, {
      headers: { Authorization: "Bearer tok" },
    });
    expect(seen.map((h) => h.authorization)).toEqual(["Bearer tok", "Bearer tok"]);
    seen.length = 0;
    await f.fetch(`http://stub.test:${port}/cross-origin-redirect`, {
      headers: { Authorization: "Bearer tok" },
    });
    expect(seen.map((h) => h.authorization)).toEqual(["Bearer tok", undefined]);
    f.close();
  });

  it("refuses a cross-origin redirect when the request carries a secret", async () => {
    const f = proxy();
    await f.fetch(`http://stub.test:${port}/same-origin-redirect`, { sameOriginOnly: true });
    seen.length = 0;
    await expect(
      f.fetch(`http://stub.test:${port}/cross-origin-redirect`, { sameOriginOnly: true }),
    ).rejects.toMatchObject({ code: "bad_url" });
    expect(seen).toHaveLength(1);
    f.close();
  });

  it("reads a byte range from a 206", async () => {
    const f = proxy();
    const res = await f.fetch(`http://stub.test:${port}/file`, {
      range: { offset: 100, length: 50 },
    });
    expect(seen[0]?.range).toBe("bytes=100-149");
    expect(seen[0]?.["accept-encoding"]).toBe("identity");
    expect(res.status).toBe(206);
    expect(Buffer.from(res.body).equals(FILE.subarray(100, 150))).toBe(true);
    f.close();
  });

  it("slices a 200 from a server that ignores ranges", async () => {
    const f = proxy();
    const res = await f.fetch(`http://stub.test:${port}/no-ranges`, {
      range: { offset: 990, length: 50 },
    });
    expect(res.status).toBe(200);
    expect(Buffer.from(res.body).equals(FILE.subarray(990, 1000))).toBe(true);
    f.close();
  });

  it("refuses a 206 for another range, and an invalid range", async () => {
    const f = proxy();
    expect(
      await codeOf(
        f.fetch(`http://stub.test:${port}/wrong-range`, { range: { offset: 100, length: 10 } }),
      ),
    ).toBe("bad_body");
    expect(
      await codeOf(f.fetch(`http://stub.test:${port}/file`, { range: { offset: -1, length: 10 } })),
    ).toBe("bad_header");
    expect(
      await codeOf(f.fetch(`http://stub.test:${port}/file`, { range: { offset: 0, length: 0 } })),
    ).toBe("bad_header");
    f.close();
  });

  it("reports the status of a failed request", async () => {
    const f = proxy();
    const err = (await f.fetch(`http://stub.test:${port}/404`).catch((e) => e)) as OutboundError;
    expect(err.code).toBe("bad_status");
    expect(err.status).toBe(404);
    expect(err.message).not.toContain("stub.test");
    f.close();
  });

  it("works on the basemap fetcher too", async () => {
    const f = createSafeFetcher({
      timeoutMs: 1000,
      maxBytes: 4096,
      maxRedirects: 0,
      allowPrivate: true,
    });
    const res = await f.fetch(`http://127.0.0.1:${port}/file`, {
      range: { offset: 0, length: 4 },
      headers: { "X-Test": "1" },
    });
    expect(res.body).toEqual(new Uint8Array(FILE.subarray(0, 4)));
    expect(seen[0]?.["x-test"]).toBe("1");
  });
});

describe("the proxy fetcher's allowlist (D-094)", () => {
  it("refuses private addresses without an allowlist entry", async () => {
    const f = proxy({ allowPrivate: NO_PRIVATE });
    expect(await codeOf(f.fetch(`http://127.0.0.1:${port}/echo`))).toBe("blocked_address");
    expect(await codeOf(f.fetch(`http://stub.test:${port}/echo`))).toBe("blocked_address");
    expect(connections).toBe(0);
    f.close();
  });

  it("allows a listed host name, and a literal address inside a listed range", async () => {
    const byName = proxy({ allowPrivate: parseAllowPrivate("stub.test") });
    expect(await codeOf(byName.fetch(`http://stub.test:${port}/echo`))).toBe("ok");
    expect(await codeOf(byName.fetch(`http://unlisted.test:${port}/echo`))).toBe("blocked_address");
    expect(await codeOf(byName.fetch(`http://127.0.0.1:${port}/echo`))).toBe("blocked_address");
    byName.close();

    const byRange = proxy({ allowPrivate: parseAllowPrivate("127.0.0.0/8") });
    expect(await codeOf(byRange.fetch(`http://127.0.0.1:${port}/echo`))).toBe("ok");
    expect(await codeOf(byRange.fetch(`http://anything.test:${port}/echo`))).toBe("ok");
    byRange.close();
  });

  it("refuses metadata addresses even when listed", async () => {
    const f = proxy({
      allowPrivate: parseAllowPrivate("metadata.test, 169.254.0.0/16, 0.0.0.0/0"),
      timeoutMs: 300,
    });
    expect(await codeOf(f.fetch("http://metadata.test/latest/meta-data/"))).toBe("blocked_address");
    expect(await codeOf(f.fetch("http://169.254.169.254/latest/meta-data/"))).toBe(
      "blocked_address",
    );
    expect(await codeOf(f.fetch("http://[::ffff:169.254.169.254]/"))).toBe("blocked_address");
    f.close();
  });

  it("refuses a redirect to a private address that is not listed", async () => {
    const f = proxy();
    expect(await codeOf(f.fetch(`http://stub.test:${port}/to-private`))).toBe("blocked_address");
    expect(await codeOf(f.fetch(`http://stub.test:${port}/to-internal-name`))).toBe(
      "blocked_address",
    );
    expect(seen).toHaveLength(2);
    f.close();
  });

  it("applies the same allowlist to probes", async () => {
    const f = proxy({ allowPrivate: parseAllowPrivate("stub.test") });
    expect(await codeOf(f.probe.fetch(`http://stub.test:${port}/echo`))).toBe("ok");
    expect(await codeOf(f.probe.fetch(`http://other.test:${port}/echo`))).toBe("blocked_address");
    f.close();
  });
});

describe("the proxy fetcher's pool and limits (D-092)", () => {
  it("reuses a pooled connection, which was checked when it was made", async () => {
    const f = proxy();
    for (let i = 0; i < 5; i++) await f.fetch(`http://stub.test:${port}/echo`);
    expect(seen).toHaveLength(5);
    expect(connections).toBe(1);
    expect(lookups).toBe(1);
    f.close();
  });

  it("opens a fresh connection per probe", async () => {
    const f = proxy();
    for (let i = 0; i < 3; i++) await f.probe.fetch(`http://stub.test:${port}/echo`);
    expect(connections).toBe(3);
    expect(lookups).toBe(3);
    f.close();
  });

  it("checks every new pooled connection", async () => {
    let address = "127.0.0.1";
    const f = createProxyFetcher(
      {
        timeoutMs: 1000,
        maxBytes: 1024,
        allowPrivate: parseAllowPrivate("127.0.0.1"),
        maxInFlight: 2,
        queue: 0,
        queueTimeoutMs: 10,
        idleTimeoutMs: 50,
      },
      { lookup: async () => [{ address, family: 4 }] },
    );
    expect(await codeOf(f.fetch(`http://rebind.test:${port}/echo`))).toBe("ok");
    // The idle socket closes; the name now points elsewhere.
    await new Promise((r) => setTimeout(r, 150));
    address = "10.9.9.9";
    expect(await codeOf(f.fetch(`http://rebind.test:${port}/echo`))).toBe("blocked_address");
    f.close();
  });

  it("answers busy beyond the per-host limit and queue", async () => {
    const f = proxy({ maxInFlight: 1, queue: 1, queueTimeoutMs: 1000 });
    const results = await Promise.all(
      [1, 2, 3].map(() => codeOf(f.fetch(`http://stub.test:${port}/slow`))),
    );
    expect(results.sort()).toEqual(["busy", "ok", "ok"]);
    f.close();
  });

  it("answers busy when the queue wait times out", async () => {
    const f = proxy({ maxInFlight: 1, queue: 5, queueTimeoutMs: 50 });
    const results = await Promise.all(
      [1, 2].map(() => codeOf(f.fetch(`http://stub.test:${port}/slow`))),
    );
    expect(results.sort()).toEqual(["busy", "ok"]);
    f.close();
  });

  it("applies the byte limit, and the smaller one to probes", async () => {
    const f = proxy({ maxBytes: 8192, probeMaxBytes: 1024 });
    expect(await codeOf(f.fetch(`http://stub.test:${port}/big`))).toBe("ok");
    expect(await codeOf(f.probe.fetch(`http://stub.test:${port}/big`))).toBe("too_large");
    f.close();
  });
});
