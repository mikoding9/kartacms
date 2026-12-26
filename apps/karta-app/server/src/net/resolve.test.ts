/** How the guard finds the address of a name (rule 13, D-223), against name servers of our own. */
import { pbkdf2 } from "node:crypto";
import dns from "node:dns";
import { mkdtempSync, writeFileSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { startDns, type TestDns } from "../testing/dns.js";
import { NO_PRIVATE, parseAllowPrivate } from "./addresses.js";
import { createResolver } from "./resolve.js";
import { createDownloader, createProxyFetcher, createSafeFetcher } from "./safe-fetch.js";
import { createSafePoster } from "./safe-post.js";

let silent: TestDns;
let names: TestDns;
let server: http.Server;
let port: number;
let hostsFile: string;
let resolvFile: string;

beforeAll(async () => {
  silent = await startDns(() => "silence");
  names = await startDns((name, type) => {
    switch (name) {
      case "both.test":
        return { A: ["8.8.8.8", "8.8.4.4"], AAAA: ["2001:4860:4860:0:0:0:0:8888"] };
      case "half.test":
        return type === "A" ? { A: ["8.8.8.8"] } : "silence";
      case "six.test":
        return { AAAA: ["2001:4860:4860:0:0:0:0:8888"] };
      case "inside.test":
        return { A: ["10.0.0.1"] };
      case "mixed.test":
        return { A: ["8.8.8.8", "10.0.0.1"] };
      case "loop.test":
      case "geoserver.gis.internal":
        return { A: ["127.0.0.1"] };
      default:
        return "missing";
    }
  });
  server = http.createServer((_, res) => res.end('{"ok":true}'));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  port = (server.address() as AddressInfo).port;
  const dir = mkdtempSync(join(tmpdir(), "fixn-"));
  hostsFile = join(dir, "hosts");
  writeFileSync(
    hostsFile,
    "# a comment\n127.0.0.1 localhost\n::1 localhost\n127.0.0.1\tOnly-Here.lan alias # more\nnonsense x\nfe80::1%lo0 localhost\n",
  );
  resolvFile = join(dir, "resolv.conf");
  writeFileSync(resolvFile, "nameserver 127.0.0.1\nsearch other.internal gis.internal\n");
});
afterAll(async () => {
  server.close();
  await silent.close();
  await names.close();
});
afterEach(() => {
  vi.restoreAllMocks();
});

const resolver = (of: TestDns, values: Parameters<typeof createResolver>[0] = {}) =>
  createResolver({ servers: [of.address], hostsFile, resolvFile, ...values });

async function took(work: () => Promise<unknown>): Promise<number> {
  const start = performance.now();
  await work();
  return performance.now() - start;
}

describe("the addresses of a name", () => {
  it("are all of them, IPv4 first", async () => {
    expect(await resolver(names)("both.test")).toEqual([
      { address: "8.8.8.8", family: 4 },
      { address: "8.8.4.4", family: 4 },
      { address: "2001:4860:4860::8888", family: 6 },
    ]);
    expect(await resolver(names)("SIX.test.")).toEqual([
      { address: "2001:4860:4860::8888", family: 6 },
    ]);
  });

  it("do not wait long for a kind that is not answered", async () => {
    let found: unknown;
    const ms = await took(async () => {
      found = await resolver(names)("half.test");
    });
    expect(found).toEqual([{ address: "8.8.8.8", family: 4 }]);
    expect(ms).toBeLessThan(1500);
  });

  it("come from the hosts file first, and from the search domains last", async () => {
    expect(await resolver(names)("only-here.lan")).toEqual([{ address: "127.0.0.1", family: 4 }]);
    expect(await resolver(names)("ALIAS.")).toEqual([{ address: "127.0.0.1", family: 4 }]);
    expect(await resolver(names)("localhost")).toEqual([
      { address: "127.0.0.1", family: 4 },
      { address: "::1", family: 6 },
    ]);
    expect(await resolver(names)("geoserver")).toEqual([{ address: "127.0.0.1", family: 4 }]);
    // A name that ends in a dot is whole.
    await expect(resolver(names)("geoserver.")).rejects.toThrow();
    await expect(resolver(names)("nowhere.test")).rejects.toThrow();
  });

  it("of a name the operator listed come from the system, once for all who wait", async () => {
    const system = vi
      .spyOn(dns.promises, "lookup")
      .mockResolvedValue([{ address: "10.1.1.1", family: 4 }] as never);
    const listed = resolver(silent, { isListed: (host) => host === "printer.local" });
    const [a, b] = await Promise.all([listed("printer.local"), listed("printer.local")]);
    expect(a).toEqual([{ address: "10.1.1.1", family: 4 }]);
    expect(b).toEqual(a);
    expect(system).toHaveBeenCalledTimes(1);
    system.mockReturnValue(new Promise(() => {}) as never);
    const quick = resolver(silent, { isListed: () => true, limitMs: 50 });
    expect(await took(() => expect(quick("printer.local")).rejects.toThrow())).toBeLessThan(1000);
  });
});

describe("a name server that never answers", () => {
  it("holds up nobody else: no thread waits for it", async () => {
    const system = vi.spyOn(dns.promises, "lookup");
    const slow = createDownloader(
      { timeoutMs: 60_000, maxBytes: 1000, allowPrivate: NO_PRIVATE },
      { lookup: resolver(silent, { limitMs: 2000 }) },
    );
    const proxy = createProxyFetcher(
      {
        timeoutMs: 60_000,
        maxBytes: 1000,
        allowPrivate: NO_PRIVATE,
        maxInFlight: 16,
        queue: 0,
        queueTimeoutMs: 1000,
      },
      { lookup: resolver(silent, { limitMs: 2000 }) },
    );
    const start = performance.now();
    const waiting = Array.from({ length: 50 }, (_, i) =>
      Promise.allSettled([
        slow.check(`http://a${i}.slow.test/`, { byAdmin: false }),
        proxy.fetch(`http://b${i}.slow.test/`),
      ]),
    );
    // Until they are all under way.
    // Fewer than a UDP socket's buffer holds: Linux dropped all but 221 of 400.
    await vi.waitFor(() => expect(silent.asked.length).toBeGreaterThanOrEqual(100), {
      timeout: 10_000,
    });
    expect(await took(() => promisify(dns.lookup)("localhost"))).toBeLessThan(500);
    expect(
      await took(() => promisify(pbkdf2)("a password", "salt", 1000, 32, "sha256")),
    ).toBeLessThan(500);
    const other = createSafeFetcher(
      { timeoutMs: 5000, maxBytes: 1000, maxRedirects: 0, allowPrivate: true },
      { lookup: resolver(names) },
    );
    expect(await took(() => other.fetchJson(`http://loop.test:${port}/`))).toBeLessThan(500);
    expect(performance.now() - start).toBeLessThan(2000);
    const ended = (await Promise.all(waiting)).flat();
    expect(performance.now() - start).toBeLessThan(5000);
    expect(ended.every((r) => r.status === "rejected" && r.reason.code === "network")).toBe(true);
    expect(system).not.toHaveBeenCalled();
    proxy.close();
  });
});

describe("the guard, with names from the DNS and the hosts file", () => {
  const code = (work: Promise<unknown>) =>
    work.then(
      () => "ok",
      (e: { code?: string }) => e.code,
    );

  it("refuses what is inside, and connects to the address it has checked", async () => {
    const lookup = resolver(names);
    const options = { timeoutMs: 5000, maxBytes: 1000, allowPrivate: NO_PRIVATE };
    const files = createDownloader(options, { lookup });
    const hooks = createSafePoster(options, { lookup });
    const spellings = [
      "http://inside.test/",
      "http://mixed.test/",
      "http://localhost/",
      "http://LOCALHOST./",
      "http://only-here.lan/",
      "http://geoserver/",
      "http://127.1/",
      "http://0x7f000001/",
      "http://2130706433/",
      "http://0177.0.0.1/",
      "http://127.0.0.1./",
      "http://[::ffff:127.0.0.1]/",
      "http://[::1]/",
      "http://①②⑦.0.0.1/",
    ];
    for (const url of spellings) {
      expect([url, await code(files.check(url, { byAdmin: true }))]).toEqual([
        url,
        "blocked_address",
      ]);
      const got = files.download(url, { byAdmin: true, idleTimeoutMs: 5000 }, async () => {});
      expect([url, await code(got)]).toEqual([url, "blocked_address"]);
      expect([url, await code(hooks.post(url, { headers: {}, body: "" }))]).toEqual([
        url,
        "blocked_address",
      ]);
    }
  });

  it("reaches hosts the operator allowed, however their name is known", async () => {
    for (const [allow, host] of [
      ["127.0.0.0/8", "only-here.lan"],
      ["127.0.0.0/8", "geoserver"],
      ["127.0.0.0/8", "loop.test"],
    ] as const) {
      const hooks = createSafePoster(
        { timeoutMs: 5000, allowPrivate: parseAllowPrivate(allow) },
        { lookup: resolver(names) },
      );
      const sent = await hooks.post(`http://${host}:${port}/`, { headers: {}, body: "" });
      expect([host, sent.status]).toEqual([host, 200]);
    }
  });

  it("asks the system only for names the operator listed, without a resolver of a test's own", async () => {
    const system = vi.spyOn(dns.promises, "lookup");
    const allowPrivate = parseAllowPrivate("LocalHost");
    const options = { timeoutMs: 5000, maxBytes: 1000, allowPrivate };
    expect(
      await code(
        createSafePoster({ ...options, allowPrivate: NO_PRIVATE }).check("http://localhost/"),
      ),
    ).toBe("blocked_address");
    expect(system).not.toHaveBeenCalled();
    const url = `http://localhost:${port}/`;
    const proxy = createProxyFetcher({ ...options, maxInFlight: 1, queue: 1, queueTimeoutMs: 99 });
    expect((await proxy.fetch(url)).status).toBe(200);
    expect(system).toHaveBeenCalledTimes(1);
    proxy.close();
    await createDownloader(options).check(url, { byAdmin: true });
    await createSafePoster(options).check(url);
    expect(system).toHaveBeenCalledTimes(3);
  });
});
