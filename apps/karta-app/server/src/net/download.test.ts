/** The guard's streaming download (D-176). */
import { createHash } from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import zlib from "node:zlib";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { NO_PRIVATE, parseAllowPrivate } from "./addresses.js";
import { createDownloader, type DownloaderOptions } from "./safe-fetch.js";
import { type DownloadInit, OutboundError } from "./types.js";

const routes = new Map<string, http.RequestListener>();
const asked: { path: string; headers: http.IncomingHttpHeaders }[] = [];
const servers: http.Server[] = [];
let base: string;
let other: string;

async function serve(): Promise<string> {
  const server = http.createServer((req, res) => {
    asked.push({ path: req.url ?? "", headers: req.headers });
    const handler = routes.get(req.url ?? "");
    if (handler) return handler(req, res);
    res.statusCode = 404;
    res.end();
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

beforeAll(async () => {
  base = await serve();
  other = await serve();
});
afterAll(() => {
  for (const server of servers) {
    server.closeAllConnections();
    server.close();
  }
});

const make = (options: Partial<DownloaderOptions> = {}, addresses?: Record<string, string>) =>
  createDownloader(
    {
      timeoutMs: 2000,
      maxBytes: 1024 * 1024,
      allowPrivate: parseAllowPrivate("127.0.0.1"),
      ...options,
    },
    addresses
      ? {
          lookup: async (host) => {
            const address = addresses[host];
            if (!address) throw new Error("ENOTFOUND");
            return [{ address, family: 4 }];
          },
        }
      : {},
  );

/** As if this computer's own address were a public one. */
const open = createDownloader(
  { timeoutMs: 2000, maxBytes: 1024 * 1024, allowPrivate: NO_PRIVATE },
  { allowAddress: (address) => address === "127.0.0.1" },
);

const init = (more: Partial<DownloadInit> = {}): DownloadInit => ({
  byAdmin: true,
  idleTimeoutMs: 1000,
  ...more,
});

const read = async (file: { body: AsyncIterable<Uint8Array> }) => {
  const parts: Uint8Array[] = [];
  for await (const part of file.body) parts.push(part);
  return Buffer.concat(parts).toString();
};

async function codeOf(work: Promise<unknown>): Promise<string> {
  const e = await work.then(
    (v) => new Error(`resolved to ${String(v)}`),
    (error: unknown) => error,
  );
  expect(e).toBeInstanceOf(OutboundError);
  // No message ever names the address.
  expect((e as Error).message).not.toMatch(/127\.0\.0\.1|token=/);
  return (e as OutboundError).code;
}

describe("download", () => {
  it("hands over the file, with a plain length, in chunks, and compressed", async () => {
    routes.set("/plain", (_, res) => res.writeHead(200, { "content-length": 5 }).end("hello"));
    routes.set("/chunks", (_, res) => {
      res.write("hel");
      res.end("lo");
    });
    routes.set("/gzip", (_, res) =>
      res.writeHead(200, { "content-encoding": "gzip" }).end(zlib.gzipSync("hello")),
    );
    for (const path of ["/plain", "/chunks", "/gzip"]) {
      expect(await make().download(base + path, init(), read), path).toBe("hello");
    }
  });

  it("refuses a file that is cut short, however it is sent", async () => {
    routes.set("/short", (_, res) => {
      res.writeHead(200, { "content-length": 100 });
      res.write("half", () => res.destroy());
    });
    routes.set("/short-chunks", (_, res) => {
      res.write("half", () => res.destroy());
    });
    const gzip = zlib.gzipSync("a".repeat(5000));
    routes.set("/short-gzip", (_, res) =>
      res.writeHead(200, { "content-encoding": "gzip" }).end(gzip.subarray(0, 20)),
    );
    // Neither a length nor chunks: its end can't be told from a broken connection.
    routes.set("/endless", (_, res) => {
      res.socket?.end("HTTP/1.1 200 OK\r\nConnection: close\r\n\r\nname,x\nA,1\n");
    });
    expect(await codeOf(make().download(`${base}/short`, init(), read))).toBe("network");
    expect(await codeOf(make().download(`${base}/short-chunks`, init(), read))).toBe("network");
    expect(await codeOf(make().download(`${base}/short-gzip`, init(), read))).toBe("bad_body");
    expect(await codeOf(make().download(`${base}/endless`, init(), read))).toBe("bad_body");
  });

  it("takes only a whole file: no part, nothing empty, no error page", async () => {
    for (const status of [204, 206, 404, 500]) {
      routes.set("/status", (_, res) => res.writeHead(status).end());
      expect(await codeOf(make().download(`${base}/status`, init(), read))).toBe("bad_status");
    }
  });

  it("bounds the size, declared or not, and after decompression", async () => {
    const small = make({ maxBytes: 100 });
    routes.set("/big", (_, res) => res.writeHead(200, { "content-length": 101 }).end());
    routes.set("/big-chunks", (_, res) => {
      res.write("a".repeat(60));
      res.end("a".repeat(60));
    });
    routes.set("/bomb", (_, res) =>
      res.writeHead(200, { "content-encoding": "gzip" }).end(zlib.gzipSync("a".repeat(90_000))),
    );
    for (const path of ["/big", "/big-chunks", "/bomb"]) {
      expect(await codeOf(small.download(base + path, init(), read)), path).toBe("too_large");
    }
  });

  it("gives up a silent server, and one that takes too long in all", async () => {
    routes.set("/silent", () => {});
    routes.set("/stalls", (_, res) => void res.write("a"));
    routes.set("/drips", (_, res) => {
      const timer = setInterval(() => res.write("a"), 20);
      res.on("close", () => clearInterval(timer));
    });
    const idle = init({ idleTimeoutMs: 60 });
    expect(await codeOf(make().download(`${base}/silent`, idle, read))).toBe("timeout");
    expect(await codeOf(make().download(`${base}/stalls`, idle, read))).toBe("timeout");
    expect(await codeOf(make({ timeoutMs: 150 }).download(`${base}/drips`, idle, read))).toBe(
      "timeout",
    );
  });

  it("doesn't count the time its reader takes as silence", async () => {
    routes.set("/two", (_, res) => {
      res.write("a");
      setTimeout(() => res.end("b"), 20);
    });
    const slow = async (file: { body: AsyncIterable<Uint8Array> }) => {
      let text = "";
      for await (const part of file.body) {
        text += Buffer.from(part).toString();
        await new Promise((resolve) => setTimeout(resolve, 120));
      }
      return text;
    };
    expect(await make().download(`${base}/two`, init({ idleTimeoutMs: 80 }), slow)).toBe("ab");
  });

  it("ends when it is told to, and passes the reader's own error through", async () => {
    routes.set("/stalls", (_, res) => void res.write("a"));
    const stop = new AbortController();
    setTimeout(() => stop.abort(), 30);
    expect(
      await codeOf(make().download(`${base}/stalls`, init({ signal: stop.signal }), read)),
    ).toBe("timeout");
    routes.set("/plain", (_, res) => res.writeHead(200, { "content-length": 5 }).end("hello"));
    const broken = new Error("storage is full");
    await expect(
      make().download(`${base}/plain`, init(), async () => {
        throw broken;
      }),
    ).rejects.toBe(broken);
  });

  it("asks only for a changed file, and takes 304 only when it asked so", async () => {
    routes.set("/same", (_, res) => res.writeHead(304).end());
    const unlessMatches = { etag: '"v1"', lastModified: "Thu, 24 Dec 2026 00:00:00 GMT" };
    expect(await make().download(`${base}/same`, init({ unlessMatches }), read)).toBeNull();
    expect(asked.at(-1)?.headers).toMatchObject({
      "if-none-match": '"v1"',
      "if-modified-since": unlessMatches.lastModified,
    });
    expect(await codeOf(make().download(`${base}/same`, init(), read))).toBe("bad_status");
  });

  it("drops the header on the way to another origin, not the question", async () => {
    routes.set("/moved", (req, res) => {
      res.writeHead(302, {
        location: req.headers.host === new URL(base).host ? `${other}/moved` : "/end",
      });
      res.end();
    });
    routes.set("/end", (_, res) => res.writeHead(200, { "content-length": 1 }).end("a"));
    asked.length = 0;
    await open.download(
      `${base}/moved`,
      init({ headers: { "X-Token": "s" }, unlessMatches: { etag: "v", lastModified: null } }),
      read,
    );
    expect(asked.map((a) => a.headers["x-token"])).toEqual(["s", undefined, undefined]);
    expect(asked.map((a) => a.headers["if-none-match"])).toEqual(["v", "v", "v"]);
  });

  it("reaches a private host only for an admin's address on the operator's list", async () => {
    routes.set("/plain", (_, res) => res.writeHead(200, { "content-length": 5 }).end("hello"));
    const url = `${base}/plain`;
    const before = asked.length;
    expect(await codeOf(make().download(url, init({ byAdmin: false }), read))).toBe(
      "blocked_address",
    );
    expect(await codeOf(make({ allowPrivate: NO_PRIVATE }).download(url, init(), read))).toBe(
      "blocked_address",
    );
    // Nor by a name that leads there.
    const { port } = new URL(base);
    const named = make({}, { "data.example": "127.0.0.1" });
    expect(
      await codeOf(
        named.download(`http://data.example:${port}/plain`, init({ byAdmin: false }), read),
      ),
    ).toBe("blocked_address");
    expect(asked.length).toBe(before);
  });

  it("checks every redirect in the same way", async () => {
    routes.set("/inside", (_, res) => res.writeHead(302, { location: "http://10.9.8.7/" }).end());
    routes.set("/metadata", (_, res) =>
      res.writeHead(302, { location: "http://169.254.169.254/latest" }).end(),
    );
    routes.set("/file", (_, res) => res.writeHead(302, { location: "file:///etc/passwd" }).end());
    routes.set("/loop", (_, res) => res.writeHead(302, { location: "/loop" }).end());
    const all = make({ allowPrivate: parseAllowPrivate("127.0.0.1 169.254.0.0/16") });
    expect(await codeOf(all.download(`${base}/inside`, init(), read))).toBe("blocked_address");
    expect(await codeOf(all.download(`${base}/metadata`, init(), read))).toBe("blocked_address");
    expect(await codeOf(all.download(`${base}/file`, init(), read))).toBe("bad_url");
    expect(await codeOf(all.download(`${base}/loop`, init(), read))).toBe("too_many_redirects");
  });

  it("lets an approved internal server lead to itself and outside, and nowhere else", async () => {
    // The other server is on the operator's list too.
    routes.set("/other", (_, res) => res.writeHead(302, { location: `${other}/end` }).end());
    routes.set("/self", (_, res) => res.writeHead(302, { location: "/end" }).end());
    routes.set("/end", (_, res) => res.writeHead(200, { "content-length": 1 }).end("a"));
    expect(await make().download(`${base}/self`, init(), read)).toBe("a");
    asked.length = 0;
    expect(await codeOf(make().download(`${base}/other`, init(), read))).toBe("blocked_address");
    expect(asked.map((a) => a.path)).toEqual(["/other"]);
    // A name on the list is no better than an address on it.
    const { port } = new URL(other);
    routes.set("/named", (_, res) =>
      res.writeHead(302, { location: `http://inside.example:${port}/end` }).end(),
    );
    const named = make(
      { allowPrivate: parseAllowPrivate("127.0.0.1 inside.example") },
      { "inside.example": "127.0.0.1" },
    );
    expect(await codeOf(named.download(`${base}/named`, init(), read))).toBe("blocked_address");
  });

  it("gives up a server below the least speed, measured once it is sending", async () => {
    const slowest = { bytesPerSecond: 10_000, afterMs: 100 };
    routes.set("/slow", (_, res) => {
      const timer = setInterval(() => res.write("abc"), 10);
      res.on("close", () => clearInterval(timer));
    });
    const error = await make()
      .download(`${base}/slow`, init({ slowest }), read)
      .catch((e: unknown) => e);
    expect(error).toMatchObject({
      code: "too_slow",
      message: expect.stringMatching(/10 KB a second/),
    });
    // Nor does the time between the headers and the first piece.
    routes.set("/made", (_, res) => {
      res.flushHeaders();
      setTimeout(() => res.end("made"), 200);
    });
    expect(await make().download(`${base}/made`, init({ slowest }), read)).toBe("made");
    // The time before the first byte, when the file is being made, doesn't count.
    routes.set("/late", (_, res) => {
      setTimeout(() => {
        res.write("a");
        setTimeout(() => res.end("b"), 20);
      }, 200);
    });
    expect(await make().download(`${base}/late`, init({ slowest }), read)).toBe("ab");
  });

  it("holds little of a large file in memory", async () => {
    const size = 64 * 1024 * 1024;
    const piece = Buffer.alloc(1024 * 1024, 1);
    routes.set("/large", (_, res) => {
      res.writeHead(200, { "content-length": size });
      let left = size / piece.length;
      const more = () => {
        while (left > 0) {
          left--;
          if (!res.write(piece)) return void res.once("drain", more);
        }
        res.end();
      };
      more();
    });
    let largest = 0;
    let total = 0;
    const hash = createHash("sha256");
    await make({ maxBytes: size }).download(`${base}/large`, init(), async (file) => {
      for await (const part of file.body) {
        largest = Math.max(largest, part.length);
        total += part.length;
        hash.update(part);
      }
    });
    expect(total).toBe(size);
    expect(largest).toBeLessThan(1024 * 1024);
  });
});

describe("check", () => {
  const { check } = make({}, { "data.example": "8.8.8.8", "inside.example": "10.0.0.1" });
  const code = (url: string, byAdmin = false) => codeOf(check(url, { byAdmin }));

  it("lets a public address through, and refuses the others without a request", async () => {
    await check("https://data.example/a.gpkg", { byAdmin: false });
    await check("http://127.0.0.1/a.gpkg", { byAdmin: true });
    expect(await code("http://127.0.0.1/a.gpkg")).toBe("blocked_address");
    expect(await code("http://[::ffff:127.0.0.1]/a.gpkg")).toBe("blocked_address");
    expect(await code("http://2130706433/a.gpkg")).toBe("blocked_address");
    expect(await code("https://inside.example/a.gpkg", true)).toBe("blocked_address");
    expect(await code("https://nowhere.example/a.gpkg")).toBe("network");
    expect(await code("ftp://data.example/a.gpkg")).toBe("bad_url");
    expect(await code("https://me:pw@data.example/a.gpkg")).toBe("bad_url");
  });
});
