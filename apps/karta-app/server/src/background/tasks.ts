/**
 * What the job queue runs in karta-app (D-185, D-191), said without the library:
 * ./worker.ts gives it to a worker, and tests call it.
 */

export const RUN_TASK = "app_schedule_run";

/**
 * Why the queue stops a run: somebody cancelled it, it took longer than it may, or it is
 * another worker's by now, which starts it again.
 */
export type StopReason = "cancelled" | "timeout" | "gone";

export interface TaskContext {
  /** The queue's id of the run; the same when it is tried again. */
  runId: string;
  /** How often it was started before: after an error, or on a worker that went silent. */
  retries: number;
  /** Aborted, with a StopReason, when the run must end. */
  signal: AbortSignal;
}

/** It ended badly, and trying again would not help. The queue keeps the message. */
export class TaskFailed extends Error {}
/** It may work in a while. The queue keeps the message. */
export class TaskTryAgain extends Error {}

/** What a worker of karta-app does with a run; the queue keeps what it resolves to. */
export type RunTask = (
  input: Record<string, unknown>,
  ctx: TaskContext,
) => Promise<Record<string, string>>;

/** A worker that takes runs, also again after the database was away. */
export interface BackgroundWorker {
  /** Takes no more runs and signs off. Resolves within a few seconds. */
  stop(): Promise<void>;
}
