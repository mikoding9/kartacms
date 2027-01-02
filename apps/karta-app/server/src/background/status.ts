/**
 * When the background work last ran, and when a karta-worker was last there (D-185, D-191,
 * D-239), read by the panel and the metrics. The job queue lists its workers, but forgets
 * those that stop; so each round of the background work writes down what it sees there.
 */
import { isNull, lt, or, type SQL, sql } from "drizzle-orm";
import type { Db } from "../db/client.js";
import * as schema from "../db/schema.js";
import { DOWNLOADS } from "../jobs/workhorse.js";

/** A worker registers every half a minute or so: after this long without, something is wrong. */
const STALLED_AFTER_SECONDS = 5 * 60;
/** How long a replica that has just started may take to its first round. */
const START_SECONDS = 2 * 60;

export interface BackgroundStatus {
  lastRoundAt: Date | null;
  stalled: boolean;
  /** When the queue last had a karta-worker that takes jobs. */
  workerSeenAt: Date | null;
  /** The background work runs, and there is no karta-worker: jobs wait. */
  workerStalled: boolean;
}

export interface BackgroundStatusService {
  get(): Promise<BackgroundStatus>;
}

export async function recordRound(db: Db): Promise<void> {
  const b = schema.backgroundStatus;
  const seen = (workers: SQL) =>
    sql`(select max(last_heartbeat_at) from workhorse.worker_registry where ${workers})`;
  const downloads = sql`${DOWNLOADS} = any(queue_names)`;
  // `greatest` passes over a null: nobody is there now.
  await db.update(b).set({
    lastRoundAt: sql`greatest(${b.lastRoundAt}, ${seen(downloads)})`,
    workerSeenAt: sql`greatest(${b.workerSeenAt}, ${seen(sql`not ${downloads}`)})`,
  });
}

/**
 * A replica begins the work. After a pause the last round is old, and that is
 * no fault yet. Only the first start since that round counts: a replica that
 * starts over and over, and never gets to a round, puts nothing off.
 */
export async function recordStart(db: Db): Promise<void> {
  const b = schema.backgroundStatus;
  await db
    .update(b)
    .set({ startedAt: sql`now()` })
    .where(or(isNull(b.startedAt), lt(b.startedAt, b.lastRoundAt)));
}

export function createBackgroundStatusService(db: Db): BackgroundStatusService {
  const b = schema.backgroundStatus;
  return {
    async get() {
      const [row] = await db
        .select({
          lastRoundAt: b.lastRoundAt,
          stalled: sql<boolean>`coalesce(${b.lastRoundAt}, ${b.createdAt})
              < now() - make_interval(secs => ${STALLED_AFTER_SECONDS})
            and coalesce(${b.startedAt} < now() - make_interval(secs => ${START_SECONDS}), true)`,
          workerSeenAt: b.workerSeenAt,
          // Known only while the rounds go on. Never seen: counted from the last start.
          workerStalled: sql<boolean>`coalesce(
            ${b.lastRoundAt} >= now() - make_interval(secs => ${STALLED_AFTER_SECONDS})
            and coalesce(${b.workerSeenAt}, ${b.startedAt}, ${b.createdAt})
              < now() - make_interval(secs => ${STALLED_AFTER_SECONDS})
            and coalesce(${b.startedAt} < now() - make_interval(secs => ${START_SECONDS}), true),
            false)`,
        })
        .from(b);
      return row ?? { lastRoundAt: null, stalled: true, workerSeenAt: null, workerStalled: false };
    },
  };
}
