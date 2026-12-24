/** What the queue knows of a run: queued or running, over, cancelled, or never heard of it. */
export type RunState = "active" | "ended" | "cancelled" | "unknown";

/**
 * Where jobs run (Hatchet, D-061), behind an interface so tests use a fake and
 * the `tiles` role starts without it. Only ./hatchet.ts implements it for real.
 */
export interface JobQueue {
  /**
   * Starts a run of the task without waiting for it; resolves to the run id.
   * The metadata goes beside the input: anyone who may see the queue sees both.
   */
  enqueue(
    task: string,
    input: Record<string, unknown>,
    metadata?: Record<string, string>,
  ): Promise<string>;
  /** Asks the queue to cancel a run. Best effort: the job row is the source of truth. */
  cancel(runId: string): Promise<void>;
  /**
   * Where a run stands (D-155). `unknown` only when the queue answered that
   * there is no such run; when it cannot be asked, this rejects.
   */
  runState(runId: string): Promise<RunState>;
}

/** A queue for processes that start no jobs (the `tiles` role). Every call fails. */
export const noJobQueue: JobQueue = {
  enqueue: () => Promise.reject(new Error("this replica has no job queue (role tiles)")),
  cancel: () => Promise.resolve(),
  runState: () => Promise.reject(new Error("this replica has no job queue (role tiles)")),
};
