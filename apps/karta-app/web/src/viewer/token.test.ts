import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { exchangeKey, KeyRejectedError, RETRY_MS, refreshDelay, startMapToken } from "./token.ts";

const KEY = `karta_abcdefgh23_${"A".repeat(43)}`;

type Reply = { status: number; body?: unknown } | "network";

function fakeFetch(replies: Reply[]) {
  const calls: { url: string; init: RequestInit }[] = [];
  let count = 0;
  const fn = vi.fn(async (input: RequestInfo | URL, init: RequestInit = {}) => {
    calls.push({ url: String(input), init });
    const reply = replies[Math.min(count, replies.length - 1)] ?? { status: 500 };
    count += 1;
    if (reply === "network") throw new TypeError("Failed to fetch");
    return new Response(reply.body === undefined ? null : JSON.stringify(reply.body), {
      status: reply.status,
    });
  });
  return { fetch: fn as unknown as typeof fetch, calls };
}

const ok = (token: string, expiresIn = 300): Reply => ({
  status: 200,
  body: { token, expiresIn, expiresAt: "2026-12-21T10:00:00Z" },
});

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

describe("exchangeKey", () => {
  it("sends the key only as a bearer header, without cookies", async () => {
    const { fetch, calls } = fakeFetch([ok("t1")]);
    await expect(exchangeKey(KEY, fetch)).resolves.toEqual({ token: "t1", expiresIn: 300 });
    expect(calls).toHaveLength(1);
    const [call] = calls;
    expect(call?.url).toBe("/api/tile-tokens");
    expect(call?.url).not.toContain(KEY);
    expect(call?.init.method).toBe("POST");
    expect(call?.init.credentials).toBe("omit");
    expect((call?.init.headers as Record<string, string> | undefined)?.authorization).toBe(
      `Bearer ${KEY}`,
    );
    expect(String(call?.init.body)).not.toContain(KEY);
  });

  it("turns a 401 into KeyRejectedError and keeps the key out of errors", async () => {
    const { fetch } = fakeFetch([{ status: 401, body: { error: "invalid_api_key" } }]);
    const error = await exchangeKey(KEY, fetch).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(KeyRejectedError);
    expect(String((error as Error).message)).not.toContain(KEY);

    const failed = fakeFetch(["network"]);
    const network = await exchangeKey(KEY, failed.fetch).catch((caught: unknown) => caught);
    expect(network).not.toBeInstanceOf(KeyRejectedError);
    expect(String((network as Error).message)).not.toContain(KEY);
  });
});

describe("refreshDelay", () => {
  it("is a minute before expiry, or half the lifetime for short tokens", () => {
    expect(refreshDelay(300)).toBe(240_000);
    expect(refreshDelay(90)).toBe(45_000);
    expect(refreshDelay(0)).toBe(0);
  });
});

describe("startMapToken", () => {
  it("exchanges once, then refreshes a minute before expiry", async () => {
    const { fetch, calls } = fakeFetch([ok("t1"), ok("t2")]);
    const source = startMapToken(KEY, { fetch });
    await expect(source.ready).resolves.toBe("t1");
    expect(source.current()).toBe("t1");

    await vi.advanceTimersByTimeAsync(239_000);
    expect(calls).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(calls).toHaveLength(2);
    expect(source.current()).toBe("t2");
    source.stop();
    await vi.advanceTimersByTimeAsync(600_000);
    expect(calls).toHaveLength(2);
  });

  it("retries a failed background refresh and keeps the token meanwhile", async () => {
    const { fetch, calls } = fakeFetch([ok("t1"), { status: 503 }, ok("t2")]);
    const source = startMapToken(KEY, { fetch });
    await source.ready;
    await vi.advanceTimersByTimeAsync(240_000);
    expect(calls).toHaveLength(2);
    expect(source.current()).toBe("t1");
    await vi.advanceTimersByTimeAsync(RETRY_MS);
    expect(calls).toHaveLength(3);
    expect(source.current()).toBe("t2");
    source.stop();
  });

  it("stops and reports when the key is refused later", async () => {
    const onRejected = vi.fn();
    const { fetch, calls } = fakeFetch([ok("t1"), { status: 401 }]);
    const source = startMapToken(KEY, { fetch, onRejected });
    await source.ready;
    await vi.advanceTimersByTimeAsync(240_000);
    expect(onRejected).toHaveBeenCalledTimes(1);
    expect(source.current()).toBeUndefined();
    await vi.advanceTimersByTimeAsync(600_000);
    expect(calls).toHaveLength(2);
  });

  it("rejects `ready` on a refused key", async () => {
    const onRejected = vi.fn();
    const { fetch } = fakeFetch([{ status: 401 }]);
    const source = startMapToken(KEY, { fetch, onRejected });
    await expect(source.ready).rejects.toBeInstanceOf(KeyRejectedError);
    expect(onRejected).toHaveBeenCalledTimes(1);
  });

  it("shares one exchange between concurrent refreshes", async () => {
    const { fetch, calls } = fakeFetch([ok("t1"), ok("t2")]);
    const source = startMapToken(KEY, { fetch });
    await source.ready;
    const [a, b] = await Promise.all([source.refresh(), source.refresh()]);
    expect([a, b]).toEqual(["t2", "t2"]);
    expect(calls).toHaveLength(2);
    source.stop();
  });
});
