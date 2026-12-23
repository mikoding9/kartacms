import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { startMaintenance, type TryLock } from "./maintenance.js";

describe("maintenance loop (D-155)", () => {
  let held = 0;
  let released = 0;
  const lock: TryLock = async () => {
    held++;
    return async () => {
      released++;
    };
  };
  const options = { lock, firstDelayMs: 1000, intervalMs: 5000 };

  beforeEach(() => {
    vi.useFakeTimers();
    held = 0;
    released = 0;
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("runs after the first delay, then every interval, releasing the lock each time", async () => {
    const task = vi.fn(async () => {});
    const loop = startMaintenance({ ...options, tasks: { task } });
    await vi.advanceTimersByTimeAsync(999);
    expect(task).toHaveBeenCalledTimes(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(task).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(task).toHaveBeenCalledTimes(3);
    expect([held, released]).toEqual([3, 3]);
    await loop.stop();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(task).toHaveBeenCalledTimes(3);
  });

  it("logs a pass that fails and still runs the other, and the next round", async () => {
    const logged: string[] = [];
    const second = vi.fn(async () => {});
    const loop = startMaintenance({
      ...options,
      log: (m) => logged.push(m),
      tasks: {
        first: async () => {
          throw new Error("Failed query: select …", { cause: new Error("connection refused") });
        },
        second,
      },
    });
    await vi.advanceTimersByTimeAsync(6000);
    expect(second).toHaveBeenCalledTimes(2);
    expect(released).toBe(2);
    expect(logged).toEqual(Array(2).fill("Maintenance: first failed: connection refused"));
    await loop.stop();
  });

  it("does nothing while another replica has the lock, or the lock cannot be taken", async () => {
    const logged: string[] = [];
    const task = vi.fn(async () => {});
    const answers = [
      async () => null,
      async () => {
        throw new Error("no database");
      },
      lock,
    ];
    const loop = startMaintenance({
      ...options,
      lock: () => (answers.shift() ?? lock)(),
      log: (m) => logged.push(m),
      tasks: { task },
    });
    await vi.advanceTimersByTimeAsync(6000);
    expect(task).not.toHaveBeenCalled();
    expect(logged).toEqual(["Maintenance skipped: no database"]);
    await vi.advanceTimersByTimeAsync(5000);
    expect(task).toHaveBeenCalledTimes(1);
    await loop.stop();
  });

  it("never overlaps rounds, and stop waits for the one under way and skips the rest of it", async () => {
    let finish = () => {};
    let aborted: boolean | undefined;
    const slow = vi.fn(async (signal: AbortSignal) => {
      await new Promise<void>((resolve) => {
        finish = resolve;
      });
      aborted = signal.aborted;
    });
    const next = vi.fn(async () => {});
    const loop = startMaintenance({ ...options, tasks: { slow, next } });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(slow).toHaveBeenCalledTimes(1);

    let stopped = false;
    const stopping = loop.stop().then(() => {
      stopped = true;
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(stopped).toBe(false);
    finish();
    await stopping;
    expect(aborted).toBe(true);
    expect(next).not.toHaveBeenCalled();
    expect(released).toBe(1);
    expect(vi.getTimerCount()).toBe(0);
  });
});
