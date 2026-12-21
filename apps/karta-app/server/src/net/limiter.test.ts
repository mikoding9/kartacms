import { afterEach, describe, expect, it, vi } from "vitest";
import { HostLimiter } from "./limiter.js";
import { OutboundError } from "./types.js";

const busyCode = (p: Promise<unknown>) =>
  p.then(
    () => "granted",
    (e: unknown) => (e instanceof OutboundError ? e.code : "other"),
  );

afterEach(() => {
  vi.useRealTimers();
});

describe("HostLimiter (D-092)", () => {
  it("lets maxInFlight through, queues the next, then refuses as busy", async () => {
    const limiter = new HostLimiter({ maxInFlight: 2, queue: 1, queueTimeoutMs: 1000 });
    const a = await limiter.acquire("h");
    const b = await limiter.acquire("h");
    let queuedGranted = false;
    const queued = limiter.acquire("h").then((release) => {
      queuedGranted = true;
      return release;
    });
    expect(limiter.stats("h")).toEqual({ inFlight: 2, waiting: 1 });
    expect(await busyCode(limiter.acquire("h"))).toBe("busy");

    a();
    const c = await queued;
    expect(queuedGranted).toBe(true);
    expect(limiter.stats("h")).toEqual({ inFlight: 2, waiting: 0 });
    b();
    c();
    expect(limiter.stats("h")).toEqual({ inFlight: 0, waiting: 0 });
  });

  it("counts hosts separately", async () => {
    const limiter = new HostLimiter({ maxInFlight: 1, queue: 0, queueTimeoutMs: 1000 });
    await limiter.acquire("a.test");
    expect(await busyCode(limiter.acquire("a.test"))).toBe("busy");
    expect(await busyCode(limiter.acquire("b.test"))).toBe("granted");
  });

  it("times a queued request out as busy and frees its place", async () => {
    vi.useFakeTimers();
    const limiter = new HostLimiter({ maxInFlight: 1, queue: 1, queueTimeoutMs: 2000 });
    const held = await limiter.acquire("h");
    const waiting = busyCode(limiter.acquire("h"));
    await vi.advanceTimersByTimeAsync(1999);
    expect(limiter.stats("h").waiting).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(await waiting).toBe("busy");
    expect(limiter.stats("h")).toEqual({ inFlight: 1, waiting: 0 });
    held();
    expect(limiter.stats("h")).toEqual({ inFlight: 0, waiting: 0 });
  });

  it("leaves the queue when the caller aborts", async () => {
    const limiter = new HostLimiter({ maxInFlight: 1, queue: 1, queueTimeoutMs: 10_000 });
    const held = await limiter.acquire("h");
    const controller = new AbortController();
    const waiting = limiter.acquire("h", controller.signal).catch((e: unknown) => e);
    controller.abort(new Error("gone"));
    expect(((await waiting) as Error).message).toBe("gone");
    expect(limiter.stats("h")).toEqual({ inFlight: 1, waiting: 0 });
    held();
  });

  it("ignores a second release", async () => {
    const limiter = new HostLimiter({ maxInFlight: 1, queue: 0, queueTimeoutMs: 10 });
    const release = await limiter.acquire("h");
    release();
    release();
    expect(limiter.stats("h")).toEqual({ inFlight: 0, waiting: 0 });
    const again = await limiter.acquire("h");
    expect(await busyCode(limiter.acquire("h"))).toBe("busy");
    again();
  });

  it("serves the queue in order", async () => {
    const limiter = new HostLimiter({ maxInFlight: 1, queue: 3, queueTimeoutMs: 10_000 });
    const order: number[] = [];
    const first = await limiter.acquire("h");
    const waits = [1, 2, 3].map((n) =>
      limiter.acquire("h").then((release) => {
        order.push(n);
        release();
      }),
    );
    first();
    await Promise.all(waits);
    expect(order).toEqual([1, 2, 3]);
    expect(limiter.stats("h")).toEqual({ inFlight: 0, waiting: 0 });
  });
});
