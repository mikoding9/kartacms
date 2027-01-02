/** The job queue on Workhorse: its SQL functions, called in our own transactions. */

import { QUEUES, TASKS } from "@karta/job-types/tasks";
import { type SQLWrapper, sql } from "drizzle-orm";
import pg from "pg";
import type { Db, Tx } from "../db/client.js";
import type { JobQueue } from "./queue.js";
import { fillIn, type Tasks } from "./tasks.js";

/** Workhorse's name for what belongs to kartaCMS in its tables. */
export const NAMESPACE = "karta";
/** The queue that karta-app itself works for; the others are karta-worker's. */
export const DOWNLOADS = "downloads";
/** Whose share a run takes that is nobody's: they have one together. */
export const NOBODY = "nobody";

/** The first turn and the last: Workhorse starts the highest priority first. */
const FIRST_TURN = 100;
const LAST_TURN = -100;

const LONGEST_WAITS = JSON.stringify(
  Object.fromEntries(Object.entries(TASKS).map(([name, task]) => [name, task.waitSeconds])),
);

/** For the checks of our records against the queue (D-155), each part of one statement. */
export const isInQueue = (runId: SQLWrapper) =>
  sql<boolean>`exists (select from workhorse.task_runtime where task_id = ${runId}::uuid)`;
/** How a run ended: `succeeded`, `failed` or `canceled`; null while it has not, or is unknown. */
export const runOutcome = (runId: SQLWrapper) =>
  sql<string | null>`(select state from workhorse.task_outcome where task_id = ${runId}::uuid)`;
/** Whether a run was added longer ago than it may wait. The caller knows whether it has begun. */
export const isOverdue = (runId: SQLWrapper, task: SQLWrapper) =>
  sql<boolean>`exists (select from workhorse.task where id = ${runId}::uuid
    and created_at < now() - make_interval(secs => (${LONGEST_WAITS}::jsonb ->> ${task}::text)::integer))`;

export function createWorkhorseQueue(db: Db, tasks: Tasks): JobQueue {
  /**
   * On a connection and in a transaction of its own: while one that declared a budget is
   * open, no worker takes a run with that budget and nobody else can declare one. Not from
   * the pool, whose connections may all be held by callers that wait here.
   */
  async function declareBudget(name: string, size: number): Promise<void> {
    const client = new pg.Client(db.$client.options);
    client.on("error", () => {});
    try {
      await client.connect();
      await client.query(
        "select count(*) from workhorse.sync_budgets_v1($1, $2::jsonb, p_prune => false)",
        [NAMESPACE, JSON.stringify([{ name, maxActive: size }])],
      );
    } finally {
      await client.end().catch(() => {});
    }
  }

  /**
   * Only a budget that is missing: a new number for the others comes with the start that
   * migrates (workhorse-schema.ts). To Workhorse a run with an unknown budget has no limit.
   */
  async function ensureBudget(tx: Tx, name: string, size: number): Promise<void> {
    const isThere = async () => {
      const { rows } = await tx.execute(
        sql`select from workhorse.budget where budget_name = ${name}`,
      );
      return rows.length > 0;
    };
    if (await isThere()) return;
    await declareBudget(name, size);
    if (!(await isThere())) throw new Error(`The job queue has no budget "${name}".`);
  }

  return {
    async add(tx, { task: name, input, person, host }) {
      const task = tasks[name];
      const values = { ...input, person: person ?? NOBODY, host };
      const budget = fillIn(task.budget, values);
      if (task.budget !== undefined) {
        if (budget === undefined || task.budgetSize === undefined) {
          throw new Error(`The task ${name} has no usable budget ("${task.budget}").`);
        }
        await ensureBudget(tx, budget, task.budgetSize);
      }
      const pause = task.retryPause;
      const turns = QUEUES[task.queue].turns === true;
      const whose = `person:${values.person}`;
      const request = {
        queue: task.queue,
        type: name,
        payload: input,
        tags: [whose],
        concurrencyKey: fillIn(task.key, values),
        budget,
        maxAttempts: task.attempts,
        executionTimeoutMs: task.timeoutSeconds * 1000,
        ...(pause && {
          retryPolicy: {
            type: "exponential",
            initialDelayMs: pause.firstSeconds * 1000,
            multiplier: pause.factor,
            maxDelayMs: pause.maxSeconds * 1000,
          },
        }),
      };
      // A person's run comes one turn after their last one that waits, and never before the
      // turn that is being served, so that nobody can go first for ever.
      const turn = turns
        ? sql`(with waiting as (
              select r.priority as turn, ${whose} = any(t.tags) as own
              from workhorse.task_runtime r join workhorse.task t on t.id = r.task_id
              where r.queue_name = ${task.queue} and r.state = 'ready')
            select greatest(${LAST_TURN}::integer, least(
              coalesce(max(turn), ${FIRST_TURN}::integer), min(turn) filter (where own) - 1))
            from waiting)`
        : sql`0`;
      // No time is given: PostgreSQL's clock counts. Ours may be ahead, and the run would wait.
      const { rows } = await tx.execute<{ id: string }>(sql`
        select task_id as id from workhorse.enqueue_batch_v1(jsonb_build_array(
          ${JSON.stringify(request)}::jsonb || jsonb_build_object('priority', ${turn})))`);
      if (!rows[0]) throw new Error("The job queue returned no run.");
      return rows[0].id;
    },

    async cancel(tx, runId) {
      await tx.execute(sql`select status from workhorse.cancel_v1(${runId}::uuid)`);
    },
  };
}
