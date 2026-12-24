/** The background tasks, as Hatchet is told of them, and how a replica starts and stops (D-185). */
import { HatchetClient } from "@hatchet-dev/typescript-sdk/v1";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { HatchetSettings } from "../config.js";
import { isAboutConnection, outageLog, shownError, startHatchetWorker } from "./hatchet.js";
import { type BackgroundOptions, backgroundTasks, roundWaker, startBackground } from "./service.js";
import { type TaskContext, TaskFailed, TaskTryAgain } from "./tasks.js";

const context = (signal = new AbortController().signal): TaskContext => ({
  runId: "r",
  retries: 0,
  signal,
});

function make(values: Partial<BackgroundOptions> = {}) {
  const log = vi.fn();
  const options: BackgroundOptions = {
    queue: { enqueue: vi.fn(async () => "id") },
    runner: {
      round: vi.fn(async () => {}),
      run: vi.fn(async () => ({ outcome: "ok" })),
      stop: vi.fn(async () => false),
    },
    uploads: {
      abortAbandoned: vi.fn(async () => 0),
      deleteLateFiles: vi.fn(async () => 0),
      deleteLeftScheduled: vi.fn(async () => 0),
    },
    downloadTimeoutMs: 12 * 60 * 60_000,
    log,
    ...values,
  };
  const task = (name: string) => {
    const found = backgroundTasks(options, new AbortController().signal).find(
      (t) => t.name === name,
    );
    if (!found) throw new Error(`no task ${name}`);
    return found;
  };
  return { options, task, log };
}

describe("the background tasks", () => {
  it("limit the runs to four, and first to one for each host, by its hash", () => {
    const { task } = make();
    const run = task("app_schedule_run");
    expect(run.limits).toEqual([
      { key: "additional_metadata.host", max: 1, others: "wait" },
      { key: "'app_schedule_run'", max: 4, others: "wait" },
    ]);
    expect(run.cron).toBeUndefined();
    // The download ends by its own limit, never by Hatchet's.
    expect(run.timeoutSeconds).toBeGreaterThan(12 * 60 * 60);
    expect(run.retries).toBe(3);
  });

  it("run a round each minute, never two at once, and one more when asked meanwhile", () => {
    const round = make().task("app_schedule_round");
    expect(round).toMatchObject({ cron: "* * * * *", retries: 0 });
    expect(round.limits).toEqual([{ key: "'app_schedule_round'", max: 1, others: "newest_waits" }]);
  });

  it("clean up in passes: one that fails doesn't stop the others", async () => {
    const { options, task, log } = make();
    vi.mocked(options.uploads.abortAbandoned).mockRejectedValue(new Error("no storage"));
    expect(await task("app_upload_cleanup").run({}, context())).toEqual({
      failed: "abandoned uploads",
    });
    expect(options.uploads.deleteLateFiles).toHaveBeenCalledOnce();
    expect(options.uploads.deleteLeftScheduled).toHaveBeenCalledOnce();
    expect(log.mock.calls.flat()).toEqual(["Clean-up: abandoned uploads failed: no storage"]);

    const cancelled = make();
    await cancelled.task("app_upload_cleanup").run({}, context(AbortSignal.abort()));
    expect(cancelled.options.uploads.abortAbandoned).not.toHaveBeenCalled();
  });
});

describe("a replica that stops", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("gives its runs back, leaves Hatchet, and then asks for a round", async () => {
    const order: string[] = [];
    const { options } = make({
      queue: {
        enqueue: async (task) => {
          order.push(task);
          return "id";
        },
      },
    });
    options.runner.stop = async () => {
      order.push("runs");
      return true;
    };
    const stop = async () => {
      order.push("worker");
    };
    await startBackground(options, () => ({ stop })).stop();
    expect(order).toEqual(["runs", "worker", "app_schedule_round"]);

    order.length = 0;
    options.runner.stop = async () => false;
    await startBackground(options, () => ({ stop })).stop();
    expect(order).toEqual(["worker"]);
  });

  it("doesn't wait for a Hatchet that is away", async () => {
    const { options } = make({ queue: { enqueue: () => new Promise(() => {}) } });
    options.runner.stop = async () => true;
    const stopped = vi.fn();
    void startBackground(options, () => ({ stop: async () => {} }))
      .stop()
      .then(stopped);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(stopped).toHaveBeenCalled();
  });

  it("asks for a round each time it is connected to Hatchet, and not before", () => {
    const { options } = make();
    let connected = () => {};
    startBackground(options, (_, onConnected) => {
      connected = onConnected;
      return { stop: async () => {} };
    });
    expect(options.queue.enqueue).not.toHaveBeenCalled();
    connected();
    expect(options.queue.enqueue).toHaveBeenCalledExactlyOnceWith("app_schedule_round", {});
  });

  it("ends a clean-up under way", async () => {
    let signal: AbortSignal | undefined;
    const { options } = make();
    options.uploads.abortAbandoned = async (o) => {
      signal = o.signal;
      return 0;
    };
    const background = startBackground(options, (tasks) => {
      void tasks.find((t) => t.name === "app_upload_cleanup")?.run({}, context());
      return { stop: async () => {} };
    });
    expect(signal?.aborted).toBe(false);
    await background.stop();
    expect(signal?.aborted).toBe(true);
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

describe("roundWaker", () => {
  const settle = () => new Promise((resolve) => setImmediate(resolve));

  it("drops no wake-up: what is asked for meanwhile comes to one more round", async () => {
    const answers: (() => void)[] = [];
    const enqueue = vi.fn(
      () => new Promise<string>((resolve) => answers.push(() => resolve("id"))),
    );
    const wake = roundWaker({ enqueue }, vi.fn());
    wake();
    wake();
    wake();
    expect(enqueue).toHaveBeenCalledTimes(1);
    answers[0]?.();
    await settle();
    expect(enqueue).toHaveBeenCalledTimes(2);
    answers[1]?.();
    await settle();
    expect(enqueue).toHaveBeenCalledTimes(2);
  });

  it("only logs when Hatchet is away", async () => {
    const log = vi.fn();
    roundWaker({ enqueue: () => Promise.reject(new Error("no Hatchet")) }, log)();
    await settle();
    expect(log.mock.calls.flat().join()).toMatch(/no Hatchet/);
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
