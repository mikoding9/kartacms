/** The background work: the rounds of a replica (D-185, D-191). Its worker: ./worker.integration.test.ts. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type BackgroundOptions, startBackground, uploadCleanup } from "./service.js";

function make(values: Partial<BackgroundOptions> = {}) {
  const log = vi.fn<(message: string) => void>();
  const runner = { round: vi.fn(async () => {}), stop: vi.fn(async () => {}) };
  const recordRound = vi.fn(async () => {});
  const finishSamples = vi.fn(async () => {});
  const worker = { stop: vi.fn(async () => {}) };
  const background = startBackground({
    runner,
    worker,
    finishSamples,
    recordRound,
    log,
    ...values,
  });
  return { background, runner, finishSamples, recordRound, worker, log };
}

describe("the clean-up of uploads", () => {
  it("is five passes, which end when the process stops", async () => {
    const uploads = {
      abortAbandoned: vi.fn(async () => 0),
      deleteLateFiles: vi.fn(async () => 0),
      deleteLeftScheduled: vi.fn(async () => 0),
      deleteReplaced: vi.fn(async () => 0),
      deleteUnused: vi.fn(async () => 0),
    };
    const { signal } = new AbortController();
    for (const pass of Object.values(uploadCleanup(uploads))) await pass(signal);
    expect(uploads.abortAbandoned).toHaveBeenCalledExactlyOnceWith({
      olderThanMs: 24 * 60 * 60_000,
      signal,
    });
    expect(uploads.deleteLateFiles).toHaveBeenCalledExactlyOnceWith({ signal });
    expect(uploads.deleteLeftScheduled).toHaveBeenCalledExactlyOnceWith({ signal });
    // D-258.
    expect(uploads.deleteReplaced).toHaveBeenCalledExactlyOnceWith({ signal });
    expect(uploads.deleteUnused).toHaveBeenCalledExactlyOnceWith({ signal });
  });
});

describe("the rounds of a replica", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("make the maps of loaded sample data, whatever fails beside it (D-219)", async () => {
    const { background, runner, finishSamples, log } = make();
    await vi.advanceTimersByTimeAsync(0);
    runner.round.mockClear();
    finishSamples.mockClear();
    runner.round.mockRejectedValueOnce(new Error("no schedules"));
    finishSamples.mockRejectedValueOnce(new Error("no map"));
    background.wake();
    await vi.advanceTimersByTimeAsync(0);
    expect(finishSamples).toHaveBeenCalledTimes(1);
    expect(log.mock.calls.map(([line]) => line)).toEqual([
      expect.stringContaining("no schedules"),
      expect.stringContaining("no map"),
    ]);
    background.wake();
    await vi.advanceTimersByTimeAsync(0);
    expect(runner.round).toHaveBeenCalledTimes(2);
    expect(finishSamples).toHaveBeenCalledTimes(2);
  });

  it("come at once, every 15 seconds, and when it is woken", async () => {
    const { background, runner } = make();
    expect(runner.round).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(14_999);
    expect(runner.round).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(runner.round).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(5_000);
    background.wake();
    expect(runner.round).toHaveBeenCalledTimes(3);
    // The timer counts from the last one: a wake-up leaves no second timer behind.
    await vi.advanceTimersByTimeAsync(14_999);
    expect(runner.round).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(1);
    expect(runner.round).toHaveBeenCalledTimes(4);
  });

  it("never overlap, and drop no wake-up: those meanwhile come to one more", async () => {
    const { background, runner } = make();
    const ends: (() => void)[] = [];
    await vi.advanceTimersByTimeAsync(0);
    runner.round.mockClear();
    runner.round.mockImplementation(() => new Promise((resolve) => ends.push(resolve)));
    background.wake();
    background.wake();
    background.wake();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(runner.round).toHaveBeenCalledTimes(1);
    ends[0]?.();
    await vi.advanceTimersByTimeAsync(0);
    expect(runner.round).toHaveBeenCalledTimes(2);
    ends[1]?.();
    await vi.advanceTimersByTimeAsync(0);
    expect(runner.round).toHaveBeenCalledTimes(2);
  });

  it("wait a minute after one that failed, and say the same failure once", async () => {
    const { runner, recordRound, log } = make();
    await vi.advanceTimersByTimeAsync(0);
    runner.round.mockClear();
    recordRound.mockClear();
    runner.round.mockRejectedValue(new Error("no database"));
    await vi.advanceTimersByTimeAsync(15_000 + 3 * 60_000);
    expect(runner.round).toHaveBeenCalledTimes(4);
    expect(log.mock.calls.flat()).toEqual([
      "Schedules: a round failed; it is tried again: no database",
    ]);
    // Only one that worked tells the panel that the work goes on.
    expect(recordRound).not.toHaveBeenCalled();
    // After it, the same failure is news again.
    runner.round.mockResolvedValueOnce();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(recordRound).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(15_000);
    expect(log).toHaveBeenCalledTimes(2);
  });

  it("end when it stops: first the runs are given back, then the worker stops", async () => {
    const { background, runner, worker } = make();
    const order: string[] = [];
    runner.stop.mockImplementation(async () => void order.push("runs"));
    worker.stop.mockImplementation(async () => void order.push("worker"));
    let end = () => {};
    await vi.advanceTimersByTimeAsync(0);
    runner.round.mockClear();
    runner.round.mockImplementation(
      () =>
        new Promise((resolve) => {
          end = resolve;
        }),
    );
    background.wake();
    background.wake();
    const stopped = vi.fn();
    void background.stop().then(stopped);
    await vi.advanceTimersByTimeAsync(0);
    // The database closes after this, so a round under way comes first.
    expect(order).toEqual(["runs", "worker"]);
    expect(stopped).not.toHaveBeenCalled();
    end();
    await vi.advanceTimersByTimeAsync(0);
    expect(stopped).toHaveBeenCalled();
    background.wake();
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(runner.round).toHaveBeenCalledTimes(1);
  });
});
