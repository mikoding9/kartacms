import { Hono } from "hono";
import { describe, expect, it } from "vitest";
import { clientAddress, connectionAddress, UNKNOWN_ADDRESS } from "./client-address.js";
import { fixedWindowLimiter, rateLimit, rateLimitMessage } from "./rate-limit.js";

describe("fixedWindowLimiter (D-121)", () => {
  it("allows `limit` hits per window and key, then says how long to wait", () => {
    let t = 0;
    const limiter = fixedWindowLimiter({ limit: 3, windowMs: 60_000, now: () => t });
    for (let i = 0; i < 3; i++) expect(limiter.hit("a").ok).toBe(true);
    expect(limiter.hit("a")).toEqual({ ok: false, retryAfterSeconds: 60 });
    expect(limiter.hit("b").ok).toBe(true); // Another key has its own window.
    t = 45_500;
    expect(limiter.hit("a")).toEqual({ ok: false, retryAfterSeconds: 15 });
    t = 60_000; // The window ends.
    expect(limiter.hit("a").ok).toBe(true);
  });

  it("keeps memory bounded: sweeps expired keys and drops the oldest at the cap", () => {
    let t = 0;
    const limiter = fixedWindowLimiter({ limit: 1, windowMs: 1000, maxKeys: 3, now: () => t });
    for (const k of ["a", "b", "c"]) limiter.hit(k);
    expect(limiter.size()).toBe(3);
    limiter.hit("d"); // Full: "a" goes.
    expect(limiter.size()).toBe(3);
    expect(limiter.hit("a").ok).toBe(true); // Forgotten, so counted afresh.
    t = 5000; // Everything has expired.
    limiter.hit("e");
    expect(limiter.size()).toBe(1);
  });

  it("words the wait in minutes, or seconds under a minute", () => {
    expect(rateLimitMessage(1)).toBe("Too many attempts. Try again in 1 second.");
    expect(rateLimitMessage(42)).toBe("Too many attempts. Try again in 42 seconds.");
    expect(rateLimitMessage(60)).toBe("Too many attempts. Try again in 1 minute.");
    expect(rateLimitMessage(61)).toBe("Too many attempts. Try again in 2 minutes.");
    expect(rateLimitMessage(3600)).toBe("Too many attempts. Try again in 60 minutes.");
  });

  it("answers 429 rate_limited with Retry-After as middleware", async () => {
    const app = new Hono();
    const limiter = fixedWindowLimiter({ limit: 1, windowMs: 60_000, now: () => 0 });
    app.post("/x", rateLimit(limiter, connectionAddress), (c) => c.text("ok"));
    expect((await app.request("/x", { method: "POST" })).status).toBe(200);
    const res = await app.request("/x", { method: "POST" });
    expect(res.status).toBe(429);
    expect(res.headers.get("retry-after")).toBe("60");
    expect(await res.json()).toEqual({
      error: "rate_limited",
      message: "Too many attempts. Try again in 1 minute.",
    });
  });
});

describe("clientAddress (D-121)", () => {
  const socket = (remoteAddress: string) => ({ incoming: { socket: { remoteAddress } } });
  const addressOf = async (trustProxy: boolean, headers: Record<string, string>, env?: object) => {
    const app = new Hono();
    const of = clientAddress(trustProxy);
    app.get("/", (c) => c.text(of(c)));
    return (await app.request("/", { headers }, env)).text();
  };

  it("uses the connection's address, ignoring X-Forwarded-For, by default", async () => {
    const xff = { "x-forwarded-for": "6.6.6.6" };
    expect(await addressOf(false, xff, socket("10.0.0.7"))).toBe("10.0.0.7");
    expect(await addressOf(false, {})).toBe(UNKNOWN_ADDRESS);
  });

  it("takes an IPv6 network of 64 bits as one client: a home or a server has a whole one", async () => {
    for (const [address, key] of [
      ["2001:db8:1:2:aaaa::1", "2001:db8:1:2::/64"],
      ["2001:DB8:1:2:ffff:1:2:3", "2001:db8:1:2::/64"],
      ["2001:db8:1:3::1", "2001:db8:1:3::/64"],
      ["fe80::1%en0", "fe80:0:0:0::/64"],
      // IPv4 in the form a socket gives it when it listens on both.
      ["::ffff:203.0.113.9", "203.0.113.9"],
      ["203.0.113.9", "203.0.113.9"],
    ] as const) {
      expect(await addressOf(false, {}, socket(address))).toBe(key);
      expect(await addressOf(true, { "x-forwarded-for": address })).toBe(key);
    }
  });

  it("uses the last X-Forwarded-For entry behind a trusted proxy", async () => {
    const env = socket("172.18.0.5");
    expect(await addressOf(true, { "x-forwarded-for": "6.6.6.6, 203.0.113.9" }, env)).toBe(
      "203.0.113.9",
    );
    expect(await addressOf(true, { "x-forwarded-for": " 198.51.100.1 " }, env)).toBe(
      "198.51.100.1",
    );
    // Some proxies add the port, which is another one each time.
    for (const [sent, key] of [
      ["198.51.100.1:50123", "198.51.100.1"],
      ["[2001:db8:1:2:3:4:5:6]:50123", "2001:db8:1:2::/64"],
    ] as const) {
      expect(await addressOf(true, { "x-forwarded-for": sent }, env)).toBe(key);
    }
    // No header, or an empty one: the connection.
    expect(await addressOf(true, {}, env)).toBe("172.18.0.5");
    expect(await addressOf(true, { "x-forwarded-for": "" }, env)).toBe("172.18.0.5");
  });
});
