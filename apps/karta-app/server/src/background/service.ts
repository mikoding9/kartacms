/**
 * The background work of karta-app (D-185, D-191). Hatchet runs what is slow and
 * can fail: a schedule's download. What only looks whether there is something to
 * do is a timer here: the rounds that find the schedules that are due and the sample
 * data that was loaded (D-219), and the clean-up of uploads (D-155), in ../maintenance.ts.
 */
import { reason } from "../reason.js";
import { MAX_RETRIES, type ScheduleRunner } from "../schedules/runner.js";
import type { UploadService } from "../uploads/service.js";
import {
  type BackgroundTask,
  type BackgroundWorker,
  HOST_KEY,
  PERSON_KEY,
  RUN_TASK,
} from "./tasks.js";

/** Downloads at once, over all replicas: each holds a part of its file in memory. */
export const MAX_RUNS = 4;
/** Of these, for the schedules that one person set: the rest is for the others' (D-223). */
const MAX_RUNS_PER_PERSON = 2;
/** How long after its last change a pending upload is aborted (D-155). */
const ABANDONED_UPLOAD_AFTER_MS = 24 * 60 * 60_000;
/** For what a run does beside its download, which has a limit of its own. */
const RUN_MARGIN_SECONDS = 15 * 60;
/** From the end of one round to the start of the next. */
const ROUND_MS = 15_000;
/** The same after a round that failed: it has begun a run and given it back. */
const FAILED_ROUND_MS = 60_000;
/** How often Hatchet is asked whether it still has this worker. */
const CHECK_MS = 60_000;
/** How long after connecting it is asked first: until a heartbeat, Hatchet calls a worker inactive. */
const FIRST_CHECK_MS = 5_000;

export interface BackgroundOptions {
  runner: Pick<ScheduleRunner, "round" | "run" | "stop">;
  /** Makes the maps of the sample data that has been loaded (D-219). */
  finishSamples: () => Promise<unknown>;
  /** Writes down that the background work runs, for the panel and the metrics. */
  recordWorking: (found: { kartaWorker: boolean }) => Promise<void>;
  /** KARTA_SCHEDULE_TIMEOUT_MS. */
  downloadTimeoutMs: number;
  log: (message: string) => void;
}

export interface Background {
  /** A round now, for a run just asked for or a job just ended. */
  wake(): void;
  stop(): Promise<void>;
}

/** The clean-up of uploads, as passes for a maintenance timer. */
export function uploadCleanup(
  uploads: Pick<
    UploadService,
    "abortAbandoned" | "deleteLateFiles" | "deleteLeftScheduled" | "deleteReplaced" | "deleteUnused"
  >,
): Record<string, (signal: AbortSignal) => Promise<unknown>> {
  return {
    "abandoned uploads": (signal) =>
      uploads.abortAbandoned({ olderThanMs: ABANDONED_UPLOAD_AFTER_MS, signal }),
    "late files": (signal) => uploads.deleteLateFiles({ signal }),
    "files of old schedules": (signal) => uploads.deleteLeftScheduled({ signal }),
    // D-258.
    "files of replaced data": (signal) => uploads.deleteReplaced({ signal }),
    "files that no layer uses": (signal) => uploads.deleteUnused({ signal }),
  };
}

/** The tasks for Hatchet. */
export function backgroundTasks({
  runner,
  downloadTimeoutMs,
}: Pick<BackgroundOptions, "runner" | "downloadTimeoutMs">): BackgroundTask[] {
  return [
    {
      name: RUN_TASK,
      // One that waits for its host takes no place from the others, only from the same
      // person; and one that waits for its person keeps no host from the others.
      limits: [
        { key: `additional_metadata.${PERSON_KEY}`, max: MAX_RUNS_PER_PERSON },
        { key: `additional_metadata.${HOST_KEY}`, max: 1 },
        { key: `'${RUN_TASK}'`, max: MAX_RUNS },
      ],
      retries: MAX_RETRIES,
      backoff: { factor: 5, maxSeconds: 5 * 60 },
      timeoutSeconds: Math.ceil(downloadTimeoutMs / 1000) + RUN_MARGIN_SECONDS,
      waitSeconds: 24 * 60 * 60,
      run: (input, ctx) => runner.run(input, ctx),
    },
  ];
}

/**
 * Starts the work on this replica. Every replica does its own rounds, without a
 * lock: a round takes each run from its row, so two at once share what is due.
 */
export function startBackground(
  options: BackgroundOptions,
  startWorker: (tasks: BackgroundTask[], onConnected: () => void) => BackgroundWorker,
): Background {
  const { runner, finishSamples, log } = options;
  let stopping = false;
  let timer: NodeJS.Timeout | undefined;
  let going: Promise<void> | undefined;
  let again = false;
  /** The last failure logged: the same one is not repeated until a round has worked. */
  let said: string | undefined;
  let saidOfSamples: string | undefined;
  let checkAt = 0;

  function say(what: string): void {
    if (what === said) return;
    said = what;
    log(what);
  }

  /** The panel hears that the work runs only while Hatchet has this worker, too. */
  async function check(): Promise<void> {
    if (Date.now() < checkAt) return;
    let found: { kartaWorker: boolean };
    try {
      found = await worker.check();
    } catch {
      return; // The worker has logged it.
    }
    await options.recordWorking(found);
    checkAt = Date.now() + CHECK_MS;
  }

  /** Whether it worked. */
  async function round(): Promise<boolean> {
    try {
      await runner.round();
      await check();
      said = undefined;
      return true;
    } catch (e) {
      if (!stopping) say(`Schedules: a round failed; it is tried again: ${reason(e)}`);
      return false;
    }
  }

  /** Apart from the schedules: what is wrong with one does not hold up the other. */
  async function samples(): Promise<void> {
    try {
      await finishSamples();
      saidOfSamples = undefined;
    } catch (e) {
      const what = `Sample data: a map could not be made; it is tried again: ${reason(e)}`;
      if (!stopping && what !== saidOfSamples) log(what);
      saidOfSamples = what;
    }
  }

  async function rounds(): Promise<void> {
    let worked: boolean;
    do {
      again = false;
      worked = await round();
      if (!stopping) await samples();
    } while (again && !stopping);
    going = undefined;
    next(worked ? ROUND_MS : FAILED_ROUND_MS);
  }

  function next(ms: number): void {
    if (stopping) return;
    timer = setTimeout(wake, ms);
    timer.unref();
  }

  /** While a round is under way, many wake-ups come to one more. */
  function wake(): void {
    if (stopping) return;
    if (going) {
      again = true;
      return;
    }
    clearTimeout(timer);
    going = rounds();
  }

  const worker = startWorker(backgroundTasks(options), () => {
    checkAt = Date.now() + FIRST_CHECK_MS;
    wake();
  });
  next(ROUND_MS);

  return {
    wake,
    async stop() {
      stopping = true;
      clearTimeout(timer);
      // First the rows, which another replica's next round starts again; then
      // Hatchet, which waits for what is under way.
      await runner.stop();
      await worker.stop();
      await going;
    },
  };
}
