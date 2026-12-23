import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { NO_PRIVATE, parseAllowPrivate } from "./addresses.js";
import { createSafePoster } from "./safe-post.js";
import { OutboundError } from "./types.js";

let server: http.Server;
let base: string;
let answer: (req: http.IncomingMessage, res: http.ServerResponse) => void;
let seen: {
  method: string | undefined;
  url: string | undefined;
  headers: http.IncomingHttpHeaders;
  body: string;
}[] = [];

beforeAll(async () => {
  server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => {
      body += chunk;
    });
    req.on("end", () => {
      seen.push({ method: req.method, url: req.url, headers: req.headers, body });
      answer(req, res);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
});
beforeEach(() => {
  seen = [];
  answer = (_req, res) => res.end("ok");
});

const local = createSafePoster({ timeoutMs: 300, allowPrivate: parseAllowPrivate("127.0.0.1") });
const strict = createSafePoster({ timeoutMs: 300, allowPrivate: NO_PRIVATE });
const message = { headers: { "webhook-id": "m1" }, body: '{"name":"Straße"}' };
const codeOf = async (work: Promise<unknown>) => {
  const error = await work.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(OutboundError);
  return (error as OutboundError).code;
};

describe("the guarded POST", () => {
  it("sends the body and the headers, and gives the status", async () => {
    expect(await local.post(`${base}/hook?a=1`, message)).toEqual({ status: 200 });
    expect(seen).toMatchObject([
      {
        method: "POST",
        url: "/hook?a=1",
        body: message.body,
        headers: { "webhook-id": "m1", "user-agent": "kartaCMS", "content-length": "18" },
      },
    ]);
  });

  it.each([400, 410, 500])("gives status %d as an answer", async (status) => {
    answer = (_req, res) => {
      res.statusCode = status;
      res.end();
    };
    expect(await local.post(base, message)).toEqual({ status });
  });

  it("does not follow a redirect", async () => {
    answer = (_req, res) => {
      res.writeHead(307, { location: `${base}/elsewhere` });
      res.end();
    };
    expect(await local.post(base, message)).toEqual({ status: 307 });
    expect(seen).toHaveLength(1);
  });

  it("refuses private addresses, literal or by name, before anything is sent", async () => {
    expect(await codeOf(strict.post(base, message))).toBe("blocked_address");
    for (const address of ["127.0.0.1", "10.0.0.1", "169.254.169.254", "::1"]) {
      const poster = createSafePoster(
        { timeoutMs: 300, allowPrivate: NO_PRIVATE },
        { lookup: async () => [{ address, family: address.includes(":") ? 6 : 4 }] },
      );
      const url = `http://hooks.example:${new URL(base).port}/`;
      expect(await codeOf(poster.post(url, message)), address).toBe("blocked_address");
      expect(await codeOf(poster.check(url)), address).toBe("blocked_address");
    }
    expect(seen).toHaveLength(0);
  });

  it("refuses metadata addresses even when the host is allowed", async () => {
    const poster = createSafePoster(
      { timeoutMs: 300, allowPrivate: parseAllowPrivate("hooks.example, 169.254.0.0/16") },
      { lookup: async () => [{ address: "169.254.169.254", family: 4 }] },
    );
    expect(await codeOf(poster.post("http://hooks.example/", message))).toBe("blocked_address");
  });

  it.each(["ftp://hooks.example/", "https://user:pw@hooks.example/", "nonsense"])(
    "refuses %s",
    async (url) => {
      expect(await codeOf(strict.check(url))).toBe("bad_url");
      expect(await codeOf(strict.post(url, message))).toBe("bad_url");
    },
  );

  it("gives up on a receiver that doesn't answer, and when told to", async () => {
    answer = () => {};
    expect(await codeOf(local.post(base, message))).toBe("timeout");
    const stop = new AbortController();
    setTimeout(() => stop.abort(), 20);
    const slow = createSafePoster({
      timeoutMs: 60_000,
      allowPrivate: parseAllowPrivate("127.0.0.1"),
    });
    expect(await codeOf(slow.post(base, { ...message, signal: stop.signal }))).toBe("timeout");
  });

  it("closes the connection on an endless answer", async () => {
    let closed: () => void = () => {};
    const done = new Promise<void>((resolve) => {
      closed = resolve;
    });
    answer = (_req, res) => {
      const timer = setInterval(() => res.write("x".repeat(8192)), 1);
      res.on("close", () => {
        clearInterval(timer);
        closed();
      });
    };
    expect(await local.post(base, message)).toEqual({ status: 200 });
    await done;
  });

  it("lets an address be saved whose name doesn't resolve now", async () => {
    const poster = createSafePoster(
      { timeoutMs: 300, allowPrivate: NO_PRIVATE },
      { lookup: async () => Promise.reject(new Error("ENOTFOUND")) },
    );
    await poster.check("https://hooks.example/");
    expect(await codeOf(poster.post("https://hooks.example/", message))).toBe("network");
  });
});
