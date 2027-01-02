/**
 * The worker for the schedules' downloads (D-185), on Workhorse. With
 * ../jobs/workhorse-schema.ts, the only module that imports the library.
 */
import { setTimeout as sleep } from "node:timers/promises";
import { QUEUES } from "@karta/job-types/tasks";
import {
  CancellationRequestedError,
  ExecutionTimeoutError,
  type HandlerContext,
  Queue,
  Worker,
} from "@stablemates/workhorse";
import pg from "pg";
import { APP_NAME } from "../brand.js";
import { DOWNLOADS } from "../jobs/workhorse.js";
import { reason } from "../reason.js";
import {
  type BackgroundWorker,
  RUN_TASK,
  type RunTask,
  type StopReason,
  TaskFailed,
  TaskTryAgain,
} from "./tasks.js";

// At its own level the library writes a line for each run and each start, and not in our form.
process.env.WORKHORSE_LOG_LEVEL ??= "warn";

const SLOTS = QUEUES[DOWNLOADS].perWorker ?? 1;

const TIMES = {
  /** A download goes on while the database is away for less than this. */
  leaseMs: 10 * 60_000,
  heartbeatMs: 15_000,
  /** How often it registers, which the panel's warnings go by (./status.ts). */
  registryIntervalMs: 30_000,
  /** What the queue does by the clock: runs that are tried again, and deleting its history. */
  maintenanceIntervalMs: 5_000,
  maintenanceRoutinePollMs: 10 * 60_000,
};

export interface DownloadWorkerOptions {
  /** A direct connection, as for LISTEN. */
  databaseUrl: string;
  run: RunTask;
  log: (message: string) => void;
  /** For tests: how often it looks after itself, and when a silent worker counts as dead. */
  watchMs?: number | undefined;
  silentMs?: number | undefined;
  /** How long the runs under way may take to end at a stop: a container is killed after 10 s. */
  stopMs?: number | undefined;
  times?: Partial<typeof TIMES> | undefined;
}

/** A connection may hang without an error: what takes longer has failed. */
const QUERY_TIMEOUT_MS = 60_000;
/** The same for the question whether the database is there. */
const ANSWER_MS = 5_000;

/** What the queue keeps of an error: a message of ours, never another's, and no stack. */
export function shownError(e: unknown): { name: string; message: string } {
  return e instanceof TaskFailed || e instanceof TaskTryAgain
    ? { name: e.constructor.name, message: e.message }
    : {
        name: "Error",
        message: `Something went wrong in ${APP_NAME}. The server's log says more.`,
      };
}

const stopReason = (why: unknown): StopReason =>
  why instanceof CancellationRequestedError
    ? "cancelled"
    : why instanceof ExecutionTimeoutError
      ? "timeout"
      : "gone";

export function startDownloadWorker(options: DownloadWorkerOptions): BackgroundWorker {
  const { run, log, watchMs = 10_000, silentMs = 60_000, stopMs = 2_000 } = options;
  const pool = new pg.Pool({
    connectionString: options.databaseUrl,
    application_name: "karta-app downloads",
    connectionTimeoutMillis: ANSWER_MS,
    query_timeout: QUERY_TIMEOUT_MS,
    keepAlive: true,
    // Each worker holds one for its heartbeats, and they share one that listens.
    max: SLOTS + 4,
  });
  // A connection that broke while idle: whoever needs the next one finds out.
  pool.on("error", () => {});
  const queue = new Queue(pool, DOWNLOADS);
  /** Those before the last only finish their runs, with what is left of them. */
  const workers = new Map<Worker, Promise<void>>();
  /** The attempt of each run that is at work in this process. */
  const attempts = new Map<string, { stop: AbortController; ended: Promise<unknown> }>();
  let current: Worker | undefined;
  let stopping = false;
  let lastAnswer = Date.now();
  /** Since when the database has answered each time, and this process was never frozen. */
  let steadySince = lastAnswer;
  let saidAway = false;

  function away(e: unknown): void {
    if (saidAway || stopping) return;
    saidAway = true;
    log(
      `Background: the job queue can't be reached; downloads wait, and it is tried again: ${reason(e)}`,
    );
  }

  /**
   * A worker may lose a run and take it again before its next heartbeat. The library tells
   * the old attempt nothing then (stablemates/workhorse#1589), and both would be at work.
   */
  async function handle(worker: Worker, input: unknown, context: HandlerContext) {
    const { id } = context.task;
    const before = attempts.get(id);
    const stop = new AbortController();
    before?.stop.abort("gone" satisfies StopReason);
    const ended = Promise.resolve(before?.ended)
      .catch(() => {})
      .then(() => work(worker, input, context, stop));
    const mine = { stop, ended };
    attempts.set(id, mine);
    try {
      return await ended;
    } finally {
      if (attempts.get(id) === mine) attempts.delete(id);
    }
  }

  async function work(
    worker: Worker,
    input: unknown,
    context: HandlerContext,
    stop: AbortController,
  ) {
    const { id, attempt, fenceToken } = context.task;
    const obey = () => stop.abort(stopReason(context.signal.reason));
    context.signal.addEventListener("abort", obey, { once: true });
    if (context.signal.aborted) obey();
    try {
      return await run(input as Record<string, unknown>, {
        runId: id,
        retries: attempt - 1,
        signal: stop.signal,
      });
    } catch (e) {
      const shown = shownError(e);
      if (e instanceof TaskFailed) {
        // The library has no error for "not again" (-1). What it sends after this is refused.
        await pool.query("select workhorse.fail_v2($1, $2, $3, $4, -1)", [
          id,
          worker.id,
          fenceToken,
          shown,
        ]);
        return null;
      }
      if (!(e instanceof TaskTryAgain)) log(`Background: ${RUN_TASK} broke: ${reason(e)}`);
      throw Object.assign(new Error(shown.message), { name: shown.name, stack: "" });
    }
  }

  function start(): void {
    const worker = new Worker(queue, {
      workerName: "karta-app",
      concurrency: SLOTS,
      ...TIMES,
      ...options.times,
    });
    worker.handle(RUN_TASK, (input, context) => handle(worker, input, context));
    current = worker;
    const ended = worker
      .run()
      .catch((e: unknown) => {
        // One that was replaced ends with the error of an outage that is long over.
        if (worker === current) away(e);
      })
      .finally(() => workers.delete(worker));
    workers.set(worker, ended);
  }

  /**
   * Workhorse's worker takes no more runs once one of its statements has failed, and ends with
   * its last run. So as soon as the database answers, another one starts beside it.
   *
   * A run whose worker is dead is tried again at once, and not only when its long lease is
   * over. Also one that was taken, but the answer got lost: nobody sends a heartbeat for it.
   * After an outage nobody could send one, so they get the time for it first.
   */
  async function watch(): Promise<void> {
    try {
      // By itself: a statement that hangs is done when the database wakes, and the one below
      // would find every worker silent then.
      const ping = { text: "select", query_timeout: ANSWER_MS };
      await pool.query(ping);
      const now = Date.now();
      if (now - lastAnswer > watchMs + ANSWER_MS) steadySince = now;
      lastAnswer = now;
      await pool.query(
        `select workhorse.fail_v2(task_id, worker_id, fence_token,
           '{"name": "WorkerSilent", "message": "The worker stopped answering."}', 0)
         from workhorse.task_runtime
         where queue_name = $1 and state = 'active' and $2
           and greatest(heartbeat_at, acquired_at, pg_postmaster_start_time())
             < clock_timestamp() - make_interval(secs => $3)`,
        [DOWNLOADS, now - steadySince > silentMs, silentMs / 1000],
      );
    } catch (e) {
      return away(e);
    }
    if (stopping) return;
    if (!current || !workers.has(current) || current.runtimeState().draining) start();
    else if (saidAway) {
      saidAway = false;
      log("Background: connected to the job queue again.");
    }
  }

  let watching: Promise<void>;
  let timer: NodeJS.Timeout | undefined;
  function keepWatching(): void {
    watching = watch().then(() => {
      if (!stopping) timer = setTimeout(keepWatching, watchMs).unref();
    });
  }
  keepWatching();

  return {
    async stop() {
      stopping = true;
      clearTimeout(timer);
      const ids = [...workers.keys()].map((worker) => worker.id);
      for (const worker of workers.keys()) worker.stop();
      const ended = Promise.all([watching, ...workers.values()]);
      await Promise.race([ended, sleep(stopMs, undefined, { ref: false })]);
      // What didn't let go in time: another replica needn't wait for a heartbeat that is missing.
      if (workers.size > 0) {
        const release = pool.query(
          `select workhorse.release_owned_v1(task_id, worker_id, fence_token)
           from workhorse.task_runtime where state = 'active' and worker_id = any($1)`,
          [ids],
        );
        await Promise.race([release.catch(() => {}), sleep(1_000, undefined, { ref: false })]);
      }
      // Not waited for: it would wait for a connection that such a run still holds.
      void pool.end();
    },
  };
}
