/**
 * What Hatchet runs for karta-app (D-185, D-191), said without Hatchet:
 * ./hatchet.ts gives these to its worker, and tests call them.
 */

export const RUN_TASK = "app_schedule_run";

/** The metadata key of what a run's host is known by in Hatchet: a hash, never its name. */
export const HOST_KEY = "host";

/** The metadata key of who set a run's schedule: an id, or NOBODY. */
export const PERSON_KEY = "person";
/** For schedules whose person was deleted. */
export const NOBODY = "nobody";

export interface TaskContext {
  /** The queue's id of the run; the same when it is tried again. */
  runId: string;
  /** How often it was started before: after an error, or on a worker that went silent. */
  retries: number;
  /** Aborted when the run is cancelled in Hatchet. */
  signal: AbortSignal;
}

/** It ended badly, and trying again would not help. The message is shown in Hatchet. */
export class TaskFailed extends Error {}
/** It may work in a while. The message is shown in Hatchet. */
export class TaskTryAgain extends Error {}

/** At most `max` runs with the same key at once, over all workers; the others wait their turn. */
export interface TaskLimit {
  /** A CEL expression over the run's `input` and `additional_metadata`. */
  key: string;
  max: number;
}

export interface BackgroundTask {
  name: string;
  /** In this order: a run takes its place in the second only when it has one in the first. */
  limits: TaskLimit[];
  /** How often an error is tried again, with these pauses. */
  retries: number;
  backoff?: { factor: number; maxSeconds: number };
  /** How long it may run. Hatchet cancels it after that. */
  timeoutSeconds: number;
  /** How long it may wait for its turn. */
  waitSeconds: number;
  /** What it resolves to is shown in Hatchet. */
  run(input: Record<string, unknown>, ctx: TaskContext): Promise<Record<string, string>>;
}

/** A worker that takes these tasks, and connects again by itself. */
export interface BackgroundWorker {
  /**
   * Resolves when Hatchet says that this worker takes runs; rejects with the reason when not.
   * `kartaWorker`: whether it has a karta-worker too, which does the jobs.
   */
  check(): Promise<{ kartaWorker: boolean }>;
  /** Takes no more tasks and signs off. Resolves within a few seconds. */
  stop(): Promise<void>;
}
