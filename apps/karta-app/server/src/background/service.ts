/**
 * The background work of karta-app (D-185): the schedules, and the clean-up of
 * uploads (D-155), as tasks for a worker. Webhooks and the maintenance timer
 * don't go through Hatchet, and lost jobs above all must not: they often mean
 * that Hatchet is in trouble.
 */
import type { JobQueue } from "../jobs/queue.js";
import { reason } from "../maintenance.js";
import { MAX_RETRIES, type ScheduleRunner } from "../schedules/runner.js";
import type { UploadService } from "../uploads/service.js";
import {
  type BackgroundTask,
  type BackgroundWorker,
  CLEANUP_TASK,
  HOST_KEY,
  ROUND_TASK,
  RUN_TASK,
} from "./tasks.js";

/** Downloads at once, over all replicas: each holds a part of its file in memory. */
const MAX_RUNS = 4;
/** Room in one worker for all of those, and for a round and a clean-up beside them. */
export const WORKER_SLOTS = MAX_RUNS + 4;
/** How long after its last change a pending upload is aborted (D-155). */
const ABANDONED_UPLOAD_AFTER_MS = 24 * 60 * 60_000;
/** How long a replica that stops tries to ask for a round: else the next minute's does it. */
const LAST_WAKE_TIMEOUT_MS = 1_000;
/** For what a run does beside its download, which has a limit of its own. */
const RUN_MARGIN_SECONDS = 15 * 60;

export interface BackgroundOptions {
  queue: Pick<JobQueue, "enqueue">;
  runner: Pick<ScheduleRunner, "round" | "run" | "stop">;
  uploads: Pick<UploadService, "abortAbandoned" | "deleteLateFiles" | "deleteLeftScheduled">;
  /** KARTA_SCHEDULE_TIMEOUT_MS. */
  downloadTimeoutMs: number;
  log: (message: string) => void;
}

/** The tasks, and the signal that ends a clean-up when this process stops. */
export function backgroundTasks(options: Omit<BackgroundOptions, "queue">, stopping: AbortSignal) {
  const { runner, uploads, log } = options;
  const passes: Record<string, (signal: AbortSignal) => Promise<unknown>> = {
    "abandoned uploads": (signal) =>
      uploads.abortAbandoned({ olderThanMs: ABANDONED_UPLOAD_AFTER_MS, signal }),
    "late files": (signal) => uploads.deleteLateFiles({ signal }),
    "files of old schedules": (signal) => uploads.deleteLeftScheduled({ signal }),
  };
  // One at a time; of those asked for meanwhile, one follows.
  const alone = (name: string) => [{ key: `'${name}'`, max: 1, others: "newest_waits" as const }];
  const tasks: BackgroundTask[] = [
    {
      name: ROUND_TASK,
      cron: "* * * * *",
      limits: alone(ROUND_TASK),
      // The next minute's round does it.
      retries: 0,
      timeoutSeconds: 5 * 60,
      waitSeconds: 5 * 60,
      async run() {
        await runner.round();
        return {};
      },
    },
    {
      name: RUN_TASK,
      // The host first: one that waits for its host takes no place from the others.
      limits: [
        { key: `additional_metadata.${HOST_KEY}`, max: 1, others: "wait" },
        { key: `'${RUN_TASK}'`, max: MAX_RUNS, others: "wait" },
      ],
      retries: MAX_RETRIES,
      backoff: { factor: 5, maxSeconds: 5 * 60 },
      timeoutSeconds: Math.ceil(options.downloadTimeoutMs / 1000) + RUN_MARGIN_SECONDS,
      waitSeconds: 24 * 60 * 60,
      run: (input, ctx) => runner.run(input, ctx),
    },
    {
      name: CLEANUP_TASK,
      cron: "*/10 * * * *",
      limits: alone(CLEANUP_TASK),
      retries: 0,
      timeoutSeconds: 60 * 60,
      waitSeconds: 5 * 60,
      async run(_, ctx) {
        const signal = AbortSignal.any([ctx.signal, stopping]);
        const failed: string[] = [];
        for (const [name, pass] of Object.entries(passes)) {
          if (signal.aborted) break;
          try {
            await pass(signal);
          } catch (e) {
            log(`Clean-up: ${name} failed: ${reason(e)}`);
            failed.push(name);
          }
        }
        return failed.length > 0 ? { failed: failed.join(", ") } : {};
      },
    },
  ];
  return tasks;
}

/** Starts the work on this replica. `stop` takes a few seconds at most. */
export function startBackground(
  options: BackgroundOptions,
  startWorker: (tasks: BackgroundTask[], onConnected: () => void) => BackgroundWorker,
): BackgroundWorker {
  const stopping = new AbortController();
  // At once after a pause, and not at the next full minute: the panel says that
  // the work has stopped until a round has run.
  const worker = startWorker(
    backgroundTasks(options, stopping.signal),
    roundWaker(options.queue, options.log),
  );
  return {
    async stop() {
      stopping.abort();
      // First the rows, so that another replica can go on; then Hatchet, which
      // waits for what is under way.
      const gaveBack = await options.runner.stop();
      await worker.stop();
      if (!gaveBack) return;
      // Only now, or the round could come to this replica. Without an answer in
      // time, the next minute's round does it.
      let timer: NodeJS.Timeout | undefined;
      await Promise.race([
        options.queue.enqueue(ROUND_TASK, {}).catch(() => {}),
        new Promise((resolve) => {
          timer = setTimeout(resolve, LAST_WAKE_TIMEOUT_MS);
        }),
      ]);
      clearTimeout(timer);
    },
  };
}

/**
 * Asks for a round now, for a run just asked for or a job just ended. While one
 * is being asked for, many come to one more. Never fails: a round comes within
 * the minute anyway.
 */
export function roundWaker(
  queue: Pick<JobQueue, "enqueue">,
  log: (message: string) => void,
): () => void {
  let asking = false;
  let again = false;
  return function wake() {
    if (asking) {
      again = true;
      return;
    }
    asking = true;
    queue
      .enqueue(ROUND_TASK, {})
      .catch((e: unknown) =>
        log(`Schedules: could not ask for a round now; the next one is due soon: ${reason(e)}`),
      )
      .finally(() => {
        asking = false;
        if (!again) return;
        again = false;
        wake();
      });
  };
}
