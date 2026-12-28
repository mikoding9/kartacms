// The worker side of Hatchet (D-185). With ../jobs/hatchet.ts, the only module that
// imports the SDK.
import { hostname } from "node:os";
import { setTimeout as sleep } from "node:timers/promises";
import {
  ConcurrencyLimitStrategy,
  HatchetClient,
  NonRetryableError,
  type Worker,
} from "@hatchet-dev/typescript-sdk/v1";
import { APP_NAME } from "../brand.js";
import type { HatchetSettings } from "../config.js";
import { reason } from "../reason.js";
import { type BackgroundTask, type BackgroundWorker, TaskFailed, TaskTryAgain } from "./tasks.js";

const FIRST_PAUSE_MS = 1_000;
const LONGEST_PAUSE_MS = 30_000;
/** How long the SDK may take to sign off: a container is killed after 10 seconds. */
const STOP_TIMEOUT_MS = 2_500;
/** The SDK tries again by itself first, every few seconds. After so long without a word it is back. */
const OUTAGE_OVER_AFTER_MS = 5 * 60_000;

/** The name that karta-worker gives itself in Hatchet (its app.py). */
const KARTA_WORKER = "karta-worker";

/** How long Hatchet may take to say how this worker is. */
const CHECK_TIMEOUT_MS = 10_000;

export interface HatchetWorkerOptions {
  tasks: BackgroundTask[];
  /** Tasks at once in this process. */
  slots: number;
  /** Called each time this worker is ready to take runs. */
  onConnected: () => void;
  log: (message: string) => void;
}

/** What Hatchet keeps and shows of an error: the message of ours, never another's, and no stack. */
export function shownError(e: unknown): Error {
  const shown =
    e instanceof TaskFailed
      ? new NonRetryableError(e.message)
      : new Error(
          e instanceof TaskTryAgain
            ? e.message
            : `Something went wrong in ${APP_NAME}. The server's log says more.`,
        );
  shown.stack = "";
  return shown;
}

/**
 * Says once that Hatchet is away, and once that it is back. The SDK repeats
 * itself at each try, and tells of every failed task, which has its own log line.
 */
export function outageLog(log: (message: string) => void, now: () => number = Date.now) {
  let downSince: number | undefined;
  let lastWord = 0;
  let wasUp = false;
  return {
    down(why: string): void {
      const isNew = downSince === undefined || now() - lastWord > OUTAGE_OVER_AFTER_MS;
      lastWord = now();
      if (!isNew) return;
      downSince = lastWord;
      log(`Background: no connection to Hatchet; schedules wait, and it is tried again: ${why}`);
    },
    up(): void {
      if (downSince === undefined && wasUp) return;
      log(`Background: ${downSince === undefined ? "connected" : "connected again"} to Hatchet.`);
      downSince = undefined;
      wasUp = true;
    },
  };
}

/** Whether a warning of the SDK is about the connection, and not about a task or a late timer. */
export const isAboutConnection = (context: string, message: string): boolean =>
  context === "ActionListener" ||
  (context === "HeartbeatController" && !message.startsWith("Heartbeat interval delay")) ||
  (context.startsWith("Worker/") && /^Could not (run worker|send .*action event)/.test(message));

export function startHatchetWorker(
  settings: HatchetSettings,
  options: HatchetWorkerOptions,
): BackgroundWorker {
  const { log } = options;
  const outage = outageLog(log);
  const stopping = new AbortController();
  let client: HatchetClient | undefined;
  let worker: Worker | undefined;

  function connect(): HatchetClient {
    const tell = (context: string) => (message: string) => {
      if (!stopping.signal.aborted && isAboutConnection(context, message)) outage.down(message);
    };
    client ??= HatchetClient.init({
      token: settings.token,
      host_port: settings.hostPort,
      tls_config: { tls_strategy: settings.tlsStrategy },
      ...(settings.apiUrl ? { api_url: settings.apiUrl } : {}),
      log_level: "WARN",
      logger: (context) => ({
        debug: () => {},
        info: () => {},
        green: () => {},
        warn: tell(context),
        error: tell(context),
      }),
    });
    return client;
  }

  const declare = (hatchet: HatchetClient, task: BackgroundTask) =>
    hatchet.task({
      name: task.name,
      retries: task.retries,
      ...(task.backoff ? { backoff: task.backoff } : {}),
      executionTimeout: `${task.timeoutSeconds}s`,
      scheduleTimeout: `${task.waitSeconds}s`,
      concurrency: task.limits.map(({ key, max }) => ({
        expression: key,
        maxRuns: max,
        limitStrategy: ConcurrencyLimitStrategy.GROUP_ROUND_ROBIN,
      })),
      fn: async (input: object, ctx) => {
        outage.up();
        try {
          return await task.run(input as Record<string, unknown>, {
            runId: ctx.workflowRunId(),
            retries: ctx.retryCount(),
            signal: ctx.abortController.signal,
          });
        } catch (e) {
          if (!(e instanceof TaskFailed || e instanceof TaskTryAgain)) {
            log(`Background: ${task.name} broke: ${reason(e)}`);
          }
          throw shownError(e);
        }
      },
    });

  /** The SDK's own signal handlers would race the order in which this process stops. */
  function withoutSignalHandlers<T>(make: () => T): T {
    const signals = ["SIGTERM", "SIGINT"] as const;
    const before = signals.map((signal) => new Set(process.listeners(signal)));
    const made = make();
    for (const [i, signal] of signals.entries()) {
      for (const listener of process.listeners(signal)) {
        if (!before[i]?.has(listener)) process.removeListener(signal, listener);
      }
    }
    return made;
  }

  /** One connection: registers the tasks and takes runs until it is lost. */
  async function listen(): Promise<void> {
    const hatchet = connect();
    const workflows = options.tasks.map((task) => declare(hatchet, task));
    const made = await withoutSignalHandlers(() =>
      hatchet.worker(`karta-app-${hostname()}`, {
        workflows,
        slots: options.slots,
        handleKill: false,
      }),
    );
    worker = made;
    if (stopping.signal.aborted) return;
    const ended = made.start();
    made.waitUntilReady(60_000).then(
      () => {
        outage.up();
        if (!stopping.signal.aborted) options.onConnected();
      },
      () => {},
    );
    await ended;
    throw new Error("the connection was closed");
  }

  async function keepListening(): Promise<void> {
    let pause = FIRST_PAUSE_MS;
    while (!stopping.signal.aborted) {
      const since = Date.now();
      try {
        await listen();
      } catch (e) {
        if (stopping.signal.aborted) return;
        outage.down(reason(e));
        // What it still runs goes on; it only takes nothing more.
        void worker?.stop().catch(() => {});
        worker = undefined;
      }
      if (Date.now() - since > 2 * LONGEST_PAUSE_MS) pause = FIRST_PAUSE_MS;
      await sleep(pause, undefined, { signal: stopping.signal, ref: false }).catch(() => {});
      pause = Math.min(pause * 2, LONGEST_PAUSE_MS);
    }
  }
  void keepListening();

  return {
    async check() {
      try {
        const id = worker?._internal.workerId;
        if (!id) throw new Error("this worker is not connected");
        const { workers } = connect();
        const [{ status }, all] = await Promise.race([
          Promise.all([workers.get(id), workers.list()]),
          sleep(CHECK_TIMEOUT_MS, undefined, { ref: false }).then(() => {
            throw new Error("Hatchet did not say how this worker is");
          }),
        ]);
        if (status !== "ACTIVE") throw new Error(`Hatchet calls this worker ${status}`);
        outage.up();
        return {
          kartaWorker: (all.rows ?? []).some(
            (w) => w.name === KARTA_WORKER && w.status === "ACTIVE",
          ),
        };
      } catch (e) {
        if (!stopping.signal.aborted) outage.down(reason(e));
        throw e;
      }
    },

    async stop() {
      stopping.abort();
      await Promise.race([
        worker?.stop().catch(() => {}),
        sleep(STOP_TIMEOUT_MS, undefined, { ref: false }),
      ]);
    },
  };
}
