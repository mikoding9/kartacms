/** The background work: what Hatchet is told, and the rounds of a replica (D-185, D-191). */
import { HatchetClient } from "@hatchet-dev/typescript-sdk/v1";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { HatchetSettings } from "../config.js";
import { isAboutConnection, outageLog, shownError, startHatchetWorker } from "./hatchet.js";
import {
  type BackgroundOptions,
  backgroundTasks,
  startBackground,
  uploadCleanup,
} from "./service.js";
import { TaskFailed, TaskTryAgain } from "./tasks.js";

function make(values: Partial<BackgroundOptions> = {}) {
  const log = vi.fn<(message: string) => void>();
  const runner = {
    round: vi.fn(async () => {}),
    run: vi.fn(async () => ({ outcome: "ok" })),
    stop: vi.fn(async () => {}),
  };
  const recordWorking = vi.fn(async (_found: { kartaWorker: boolean }) => {});
  const finishSamples = vi.fn(async () => {});
  const worker = { check: vi.fn(async () => ({ kartaWorker: true })), stop: vi.fn(async () => {}) };
  let connected = () => {};
  const background = startBackground(
    { runner, finishSamples, recordWorking, downloadTimeoutMs: 1_000, log, ...values },
    (_, onConnected) => {
      connected = onConnected;
      return worker;
    },
  );
  return {
    background,
    runner,
    finishSamples,
    recordWorking,
    worker,
    log,
    connect: () => connected(),
  };
}

describe("the task for Hatchet", () => {
  it("limits the runs to four, before that to one for each host, and first to two of a person", () => {
    const { runner } = make();
    const tasks = backgroundTasks({ runner, downloadTimeoutMs: 12 * 60 * 60_000 });
    // Whatever Hatchet starts by the clock counts as a run, also when nothing is due (D-191).
    expect(tasks.map((t) => t.name)).toEqual(["app_schedule_run"]);
    const [run] = tasks;
    expect(run?.limits).toEqual([
      { key: "additional_metadata.person", max: 2 },
      { key: "additional_metadata.host", max: 1 },
      { key: "'app_schedule_run'", max: 4 },
    ]);
    // The download ends by its own limit, never by Hatchet's.
    expect(run?.timeoutSeconds).toBeGreaterThan(12 * 60 * 60);
    expect(run?.retries).toBe(3);
  });
});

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

  it("come every 15 seconds, and at once when it is connected or woken", async () => {
    const { background, runner, connect } = make();
    await vi.advanceTimersByTimeAsync(14_999);
    expect(runner.round).toHaveBeenCalledTimes(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(runner.round).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(runner.round).toHaveBeenCalledTimes(3);
    connect();
    expect(runner.round).toHaveBeenCalledTimes(4);
    await vi.advanceTimersByTimeAsync(5_000);
    background.wake();
    expect(runner.round).toHaveBeenCalledTimes(5);
    // The timer counts from the last one: a wake-up leaves no second timer behind.
    await vi.advanceTimersByTimeAsync(14_999);
    expect(runner.round).toHaveBeenCalledTimes(5);
    await vi.advanceTimersByTimeAsync(1);
    expect(runner.round).toHaveBeenCalledTimes(6);
  });

  it("never overlap, and drop no wake-up: those meanwhile come to one more", async () => {
    const { background, runner } = make();
    const ends: (() => void)[] = [];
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
    const { runner, recordWorking, log } = make();
    runner.round.mockRejectedValue(new Error("no Hatchet"));
    await vi.advanceTimersByTimeAsync(15_000 + 3 * 60_000);
    expect(runner.round).toHaveBeenCalledTimes(4);
    expect(log.mock.calls.flat()).toEqual([
      "Schedules: a round failed; it is tried again: no Hatchet",
    ]);
    expect(recordWorking).not.toHaveBeenCalled();
    // After one that worked, it is news again.
    runner.round.mockResolvedValueOnce();
    await vi.advanceTimersByTimeAsync(60_000 + 15_000);
    expect(log).toHaveBeenCalledTimes(2);
  });

  it("say once a minute that the work runs, and only while Hatchet has the worker", async () => {
    const { worker, recordWorking, runner, connect } = make();
    connect();
    await vi.advanceTimersByTimeAsync(0);
    // Hatchet calls a worker inactive until its first heartbeat, so it isn't asked at once.
    expect(runner.round).toHaveBeenCalledTimes(1);
    expect(worker.check).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(74_999);
    expect(recordWorking).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(recordWorking).toHaveBeenCalledTimes(2);

    worker.check.mockRejectedValue(new Error("away"));
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(recordWorking).toHaveBeenCalledTimes(2);
    // Runs that have ended are still settled.
    expect(runner.round.mock.calls.length).toBeGreaterThan(20);
    worker.check.mockResolvedValue({ kartaWorker: false });
    await vi.advanceTimersByTimeAsync(15_000);
    expect(recordWorking).toHaveBeenCalledTimes(3);
    expect(recordWorking).toHaveBeenLastCalledWith({ kartaWorker: false });
  });

  it("end when it stops: first the runs are given back, then it leaves Hatchet", async () => {
    const { background, runner, worker } = make();
    const order: string[] = [];
    runner.stop.mockImplementation(async () => void order.push("runs"));
    worker.stop.mockImplementation(async () => void order.push("worker"));
    let end = () => {};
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

describe("the worker", () => {
  it("says when it is ready to take runs", async () => {
    let ready = () => {};
    const worker = {
      start: () => new Promise<void>(() => {}),
      stop: async () => {},
      waitUntilReady: () =>
        new Promise<void>((resolve) => {
          ready = resolve;
        }),
    };
    const init = vi
      .spyOn(HatchetClient, "init")
      .mockReturnValue({ worker: async () => worker } as unknown as HatchetClient);
    const onConnected = vi.fn();
    const started = startHatchetWorker(
      { token: "x".repeat(32), hostPort: "127.0.0.1:1", tlsStrategy: "none" } as HatchetSettings,
      { tasks: [], slots: 1, onConnected, log: () => {} },
    );
    await new Promise((resolve) => setImmediate(resolve));
    expect(onConnected).not.toHaveBeenCalled();
    ready();
    await new Promise((resolve) => setImmediate(resolve));
    expect(onConnected).toHaveBeenCalledOnce();
    await started.stop();
    init.mockRestore();
  });
});

describe("asking Hatchet for the worker", () => {
  it("passes only when Hatchet calls it active", async () => {
    const internal: { workerId?: string } = {};
    const worker = {
      _internal: internal,
      start: () => new Promise<void>(() => {}),
      stop: async () => {},
      waitUntilReady: () => new Promise<void>(() => {}),
    };
    const get = vi.fn(async () => ({ status: "ACTIVE" }));
    // Hatchet goes on listing the workers that are gone.
    const rows = [
      { name: "karta-app-one", status: "ACTIVE" },
      { name: "karta-worker", status: "INACTIVE" },
    ];
    const list = vi.fn(async () => ({ rows }));
    const init = vi.spyOn(HatchetClient, "init").mockReturnValue({
      worker: async () => worker,
      workers: { get, list },
    } as unknown as HatchetClient);
    const log = vi.fn();
    const started = startHatchetWorker(
      { token: "x".repeat(32), hostPort: "127.0.0.1:1", tlsStrategy: "none" } as HatchetSettings,
      { tasks: [], slots: 1, onConnected: () => {}, log },
    );
    await new Promise((resolve) => setImmediate(resolve));
    await expect(started.check()).rejects.toThrow("not connected");
    internal.workerId = "w1";
    expect(await started.check()).toEqual({ kartaWorker: false });
    rows.push({ name: "karta-worker", status: "ACTIVE" });
    expect(await started.check()).toEqual({ kartaWorker: true });
    expect(get).toHaveBeenCalledWith("w1");
    get.mockResolvedValue({ status: "INACTIVE" });
    await expect(started.check()).rejects.toThrow("INACTIVE");
    expect(log.mock.calls.flat()).toEqual([
      expect.stringMatching(/no connection to Hatchet.*not connected/),
      "Background: connected again to Hatchet.",
      expect.stringMatching(/no connection to Hatchet.*INACTIVE/),
    ]);
    await started.stop();
    init.mockRestore();
  });
});

describe("what Hatchet and the log are told", () => {
  it("shows Hatchet our own messages only, without a stack", () => {
    const failed = shownError(new TaskFailed("The address answered with status 404."));
    expect(failed).toMatchObject({
      message: "The address answered with status 404.",
      stack: "",
    });
    expect(failed.constructor.name).toBe("NonRetryableError");
    const again = shownError(new TaskTryAgain("The connection broke."));
    expect(again.message).toBe("The connection broke.");
    expect(again.constructor.name).toBe("Error");
    const other = shownError(new Error("select … where url = 'https://a.example/?key=x'"));
    expect(other.message).toMatch(/^Something went wrong/);
    expect(other.stack).toBe("");
  });

  it("says once that Hatchet is away, and once that it is back", () => {
    let now = 0;
    const log = vi.fn();
    const outage = outageLog(log, () => now);
    outage.up();
    outage.up();
    for (; now < 60 * 60_000; now += 10_000) outage.down("UNAVAILABLE");
    outage.up();
    expect(log.mock.calls.flat()).toEqual([
      "Background: connected to Hatchet.",
      expect.stringMatching(/no connection to Hatchet.*UNAVAILABLE/),
      "Background: connected again to Hatchet.",
    ]);
    // It came back without a word, and went away again.
    outage.down("a");
    now += 10 * 60_000;
    outage.down("b");
    expect(log).toHaveBeenCalledTimes(5);
  });

  it("tells the SDK's words on the connection from those on tasks", () => {
    for (const [context, message, is] of [
      ["ActionListener", "Listener encountered an error: UNAVAILABLE", true],
      ["HeartbeatController", "Failed to send heartbeat", true],
      ["HeartbeatController", "Heartbeat interval delay (80014ms >> 4000ms)", false],
      ["Worker/karta-app-a", "Could not run worker: 14 UNAVAILABLE", true],
      ["Worker/karta-app-a", "Could not send action event: 14 UNAVAILABLE", true],
      ["Worker/karta-app-a", "Task app_schedule_run failed: status 404", false],
      ["Worker/karta-app-a", "Cancellation: task run x returned after cancellation", false],
    ] as const) {
      expect(isAboutConnection(context, message), message).toBe(is);
    }
  });
});
