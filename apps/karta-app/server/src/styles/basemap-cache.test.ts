import { describe, expect, it } from "vitest";
import { OutboundError } from "../net/types.js";
import { createBasemapStyleCache } from "./basemap-cache.js";
import { checkStyle } from "./style-check.js";

const URL_A = "https://basemaps.example.test/a/style.json";

function style(name = "A") {
  return {
    version: 8,
    name,
    sources: { omt: { type: "vector", url: "https://basemaps.example.test/tiles.json" } },
    layers: [
      { id: "bg", type: "background", paint: { "background-color": "#fff" } },
      { id: "water", type: "fill", source: "omt", "source-layer": "water" },
    ],
  };
}

type Reply = { ok: true; json: unknown; url?: string } | { ok: false; error: Error };

function setup(opts: { ttlMs?: number; staleTtlMs?: number; negativeTtlMs?: number } = {}) {
  let t = 1_000_000;
  const replies: Reply[] = [];
  const calls: string[] = [];
  const logs: string[] = [];
  const pending: (() => void)[] = [];
  let hold = false;
  const fetcher = {
    async fetchJson(url: string) {
      calls.push(url);
      if (hold) await new Promise<void>((r) => pending.push(r));
      const reply = replies.shift() ?? { ok: false, error: new Error("no reply queued") };
      if (!reply.ok) throw reply.error;
      return { url: reply.url ?? url, json: reply.json };
    },
  };
  const cache = createBasemapStyleCache(fetcher, {
    ttlMs: opts.ttlMs ?? 60_000,
    staleTtlMs: opts.staleTtlMs ?? 600_000,
    ...(opts.negativeTtlMs !== undefined ? { negativeTtlMs: opts.negativeTtlMs } : {}),
    now: () => t,
    log: (m) => logs.push(m),
  });
  return {
    cache,
    calls,
    logs,
    ok: (json: unknown, url?: string) => replies.push({ ok: true, json, ...(url ? { url } : {}) }),
    fail: (error: Error = new OutboundError("timeout", "timed out")) =>
      replies.push({ ok: false, error }),
    advance: (ms: number) => {
      t += ms;
    },
    hold: (v: boolean) => {
      hold = v;
    },
    release: () => {
      for (const r of pending.splice(0)) r();
    },
  };
}

describe("createBasemapStyleCache", () => {
  it("fetches once and serves fresh entries from memory", async () => {
    const s = setup();
    s.ok(style(), "https://cdn.example.test/final/style.json");
    const first = await s.cache.get(URL_A);
    expect(first?.style.name).toBe("A");
    expect(first?.styleUrl).toBe("https://cdn.example.test/final/style.json");
    s.advance(59_000);
    expect(await s.cache.get(URL_A)).toBe(first);
    expect(s.calls).toEqual([URL_A]);
  });

  it("refetches after the TTL", async () => {
    const s = setup();
    s.ok(style("A"));
    s.ok(style("B"));
    await s.cache.get(URL_A);
    s.advance(60_000);
    expect((await s.cache.get(URL_A))?.style.name).toBe("B");
    expect(s.calls).toHaveLength(2);
  });

  it("coalesces concurrent requests for the same URL", async () => {
    const s = setup();
    s.hold(true);
    s.ok(style());
    const ps = [s.cache.get(URL_A), s.cache.get(URL_A), s.cache.get(URL_A)];
    await Promise.resolve();
    s.release();
    const results = await Promise.all(ps);
    expect(s.calls).toHaveLength(1);
    expect(results[0]).toBeDefined();
    expect(results[1]).toBe(results[0]);
    expect(results[2]).toBe(results[0]);
  });

  it("serves the stale entry when a refetch fails, while younger than staleTtlMs", async () => {
    const s = setup({ ttlMs: 60_000, staleTtlMs: 300_000 });
    s.ok(style("A"));
    const first = await s.cache.get(URL_A);
    s.advance(120_000);
    s.fail();
    expect(await s.cache.get(URL_A)).toBe(first);
    expect(s.logs).toHaveLength(1);
    expect(s.logs[0]).toContain("timed out");
    expect(s.logs[0]).toContain("last good copy");

    // Past staleTtlMs and the negative cache: nothing to serve.
    s.advance(200_000);
    s.fail();
    expect(await s.cache.get(URL_A)).toBeUndefined();
    expect(s.logs).toHaveLength(2);
  });

  it("remembers failures briefly, then retries", async () => {
    const s = setup({ negativeTtlMs: 30_000 });
    s.fail(new OutboundError("blocked_address", "private address"));
    expect(await s.cache.get(URL_A)).toBeUndefined();
    s.advance(10_000);
    expect(await s.cache.get(URL_A)).toBeUndefined();
    expect(s.calls).toHaveLength(1);
    expect(s.logs).toHaveLength(1);
    s.advance(20_000);
    s.ok(style());
    expect((await s.cache.get(URL_A))?.style.name).toBe("A");
    expect(s.calls).toHaveLength(2);
  });

  it("serves stale during the negative-cache window", async () => {
    const s = setup();
    s.ok(style("A"));
    const first = await s.cache.get(URL_A);
    s.advance(60_000);
    s.fail();
    expect(await s.cache.get(URL_A)).toBe(first);
    s.advance(1_000);
    expect(await s.cache.get(URL_A)).toBe(first);
    expect(s.calls).toHaveLength(2);
  });

  it("rejects what is not a usable style", async () => {
    const s = setup({ negativeTtlMs: 0 });
    for (const bad of [
      [],
      "style",
      { version: 7, sources: {}, layers: [] },
      { version: 8, layers: [] },
      { version: 8, sources: {}, layers: {} },
      { version: 8, sources: {}, layers: [{ id: "x", type: "fill", source: "missing" }] },
    ]) {
      s.ok(bad);
      expect(await s.cache.get(URL_A)).toBeUndefined();
    }
    expect(s.logs).toHaveLength(6);
    expect(s.logs.at(-1)).toContain("invalid style");
  });

  it("keeps URLs apart", async () => {
    const s = setup();
    s.ok(style("A"));
    s.ok(style("B"));
    expect((await s.cache.get(URL_A))?.style.name).toBe("A");
    expect((await s.cache.get("https://other.example.test/s.json"))?.style.name).toBe("B");
  });

  it("never throws, even when the fetcher throws synchronously", async () => {
    const cache = createBasemapStyleCache(
      {
        fetchJson: () => {
          throw new Error("boom");
        },
      },
      { ttlMs: 1, staleTtlMs: 1, log: () => {} },
    );
    await expect(cache.get(URL_A)).resolves.toBeUndefined();
  });
});

describe("checkStyle", () => {
  it("accepts a valid style", async () => {
    expect(await checkStyle(style())).toBeUndefined();
  });

  it("summarises at most three validation errors", async () => {
    const bad = {
      version: 8,
      sources: {},
      layers: [1, 2, 3, 4, 5].map((i) => ({ id: `l${i}`, type: "fill", source: "missing" })),
    };
    expect(await checkStyle(bad)).toMatch(/^invalid style: .*\(\+2 more\)$/);
  });

  it("gives up on a style that takes too long, and holds nobody up meanwhile (D-223)", async () => {
    const slow = { ...style(), layers: Array.from({ length: 100_000 }, () => ({})) };
    let longest = 0;
    let last = performance.now();
    const beat = setInterval(() => {
      longest = Math.max(longest, performance.now() - last);
      last = performance.now();
    }, 10);
    expect(await checkStyle(slow, 1500)).toBe("checking it takes too long");
    clearInterval(beat);
    expect(longest).toBeLessThan(1000);
  });
});

it("leaves an address's query out of the log: it may hold a key (D-223)", async () => {
  const t = setup();
  t.fail();
  await t.cache.get(`${URL_A}?key=abc`);
  expect(t.logs).toEqual([`basemap style ${URL_A}: timed out`]);
});
