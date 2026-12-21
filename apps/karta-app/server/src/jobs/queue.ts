/**
 * Where jobs run (Hatchet, D-061), behind an interface so tests use a fake and
 * the `tiles` role starts without it. Only ./hatchet.ts implements it for real.
 */
export interface JobQueue {
  /** Starts a run of the task without waiting for it; resolves to the run id. */
  enqueue(task: string, input: Record<string, unknown>): Promise<string>;
  /** Asks the queue to cancel a run. Best effort: the job row is the source of truth. */
  cancel(runId: string): Promise<void>;
}

/** A queue for processes that start no jobs (the `tiles` role). Every call fails. */
export const noJobQueue: JobQueue = {
  enqueue: () => Promise.reject(new Error("this replica has no job queue (role tiles)")),
  cancel: () => Promise.resolve(),
};
