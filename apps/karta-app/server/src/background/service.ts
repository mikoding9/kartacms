/**
 * The background work of karta-app (D-185, D-191). The job queue runs what is slow and
 * can fail: a schedule's download (./worker.ts). What only looks whether there is something to
 * do is a timer here: the rounds that find the schedules that are due and the sample
 * data that was loaded (D-219), and the clean-up of uploads (D-155), in ../maintenance.ts.
 */
import { reason } from "../reason.js";
import type { ScheduleRunner } from "../schedules/runner.js";
import type { UploadService } from "../uploads/service.js";
import type { BackgroundWorker } from "./tasks.js";

/** How long after its last change a pending upload is aborted (D-155). */
const ABANDONED_UPLOAD_AFTER_MS = 24 * 60 * 60_000;
/** From the end of one round to the start of the next. */
const ROUND_MS = 15_000;
/** The same after a round that failed: it has begun a run and given it back. */
const FAILED_ROUND_MS = 60_000;

export interface BackgroundOptions {
  runner: Pick<ScheduleRunner, "round" | "stop">;
  /** Takes the runs that the rounds add to the queue. */
  worker: BackgroundWorker;
  /** Makes the maps of the sample data that has been loaded (D-219). */
  finishSamples: () => Promise<unknown>;
  /** Writes down which workers the queue has, after each round that worked. */
  recordRound: () => Promise<void>;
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

/**
 * Starts the work on this replica. Every replica does its own rounds, without a
 * lock: a round takes each run from its row, so two at once share what is due.
 */
export function startBackground(options: BackgroundOptions): Background {
  const { runner, worker, finishSamples, log } = options;
  let stopping = false;
  let timer: NodeJS.Timeout | undefined;
  let going: Promise<void> | undefined;
  let again = false;
  /** The last failure logged: the same one is not repeated until a round has worked. */
  let said: string | undefined;
  let saidOfSamples: string | undefined;

  function say(what: string): void {
    if (what === said) return;
    said = what;
    log(what);
  }

  /** Whether it worked. */
  async function round(): Promise<boolean> {
    try {
      await runner.round();
      await options.recordRound();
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

  wake();

  return {
    wake,
    async stop() {
      stopping = true;
      clearTimeout(timer);
      // First the rows, which another replica's next round starts again; then
      // the worker, which waits a moment for what is under way.
      await runner.stop();
      await worker.stop();
      await going;
    },
  };
}
