import type { Tx } from "../db/client.js";
import type { TaskName } from "./tasks.js";

/** What the queue knows of a run: waiting or running, over, cancelled, or never heard of it. */
export type RunState = "active" | "ended" | "cancelled" | "unknown";

export interface NewRun {
  task: TaskName;
  /** The job's payload exactly as its JSON Schema defines it (rule 9): ids, never a secret. */
  input: Record<string, unknown>;
  /** Whose share of the workers it takes, and whose turn; null for nobody's. */
  person: string | null;
  /** For a download: what its server is known by. Without one it waits for no other. */
  host?: string | null;
}

/**
 * Hands out the runs (Workhorse, in our own database), behind an interface so that tests
 * use a fake and the `tiles` role starts without it. Only ./workhorse.ts implements it for
 * real. `karta.jobs` stays the record of every job (rule 8).
 */
export interface JobQueue {
  /**
   * Adds a run in the caller's transaction and resolves to its id: a worker sees it after
   * the commit, and after a rollback there is none.
   */
  add(tx: Tx, run: NewRun): Promise<string>;
  /** Takes back a run that waits, and tells the worker of one that runs, after the commit. */
  cancel(tx: Tx, runId: string): Promise<void>;
  /** Where a run stands (D-155). */
  runState(runId: string): Promise<RunState>;
}

const none = () => Promise.reject(new Error("this replica has no job queue (role tiles)"));

/** A queue for processes that start no jobs (the `tiles` role). Every call fails. */
export const noJobQueue: JobQueue = { add: none, cancel: none, runState: none };
