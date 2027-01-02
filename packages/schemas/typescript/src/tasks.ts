/** How each task runs in the queue: jobs/tasks.json, for the server and the worker. */
import { TASK_DATA } from "./generated/tasks.ts";

export type QueueName = keyof typeof TASK_DATA.queues;
export type TaskName = keyof typeof TASK_DATA.tasks;

export interface QueueSettings {
  /** Runs at once in one worker. Without it the worker decides. */
  perWorker?: number;
  /** Runs at once over all workers. */
  atOnce?: number;
  /** Runs at once with the same key. */
  perKey?: number;
  /** People take turns: nobody's second run goes before another's first. */
  turns?: boolean;
}

/**
 * `{name}` in a key or a budget is a value of the payload, or `person` or `host`, which the
 * sender gives. A `…Setting` is the operator's setting that replaces the number before it.
 */
export interface TaskSettings {
  queue: QueueName;
  /** Runs with the same key go one after the other (the queue's `perKey`). Without its value: no key. */
  key?: string;
  /** Runs with the same budget: at most `budgetSize` at once. Without a person, nobody's. */
  budget?: string;
  budgetSize?: number;
  budgetSetting?: string;
  /** Starts in all: after a dead worker, or an error that the task wants to try again. */
  attempts: number;
  retryPause?: { firstSeconds: number; factor: number; maxSeconds: number };
  timeoutSeconds: number;
  /** In milliseconds when its name ends in `_MS`, otherwise in seconds. */
  timeoutSetting?: string;
  /** For what the task does beside what the timeout is about. */
  timeoutExtraSeconds?: number;
  /** How long it may wait for its start (`karta-app` looks after that). */
  waitSeconds: number;
}

export const QUEUES: Readonly<Record<QueueName, QueueSettings>> = TASK_DATA.queues;
export const TASKS: Readonly<Record<TaskName, TaskSettings>> = TASK_DATA.tasks;
