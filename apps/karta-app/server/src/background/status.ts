/**
 * When the background work last ran (D-185, D-191): written about each minute by a
 * replica whose rounds work and whose worker the job queue has, read by the panel and the metrics.
 */
import { isNull, lt, or, sql } from "drizzle-orm";
import type { Db } from "../db/client.js";
import * as schema from "../db/schema.js";

/** It is written each minute: after this long without, something is wrong. */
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

export async function recordRound(
  db: Db,
  { kartaWorker }: { kartaWorker: boolean },
): Promise<void> {
  const now = { lastRoundAt: sql`now()`, ...(kartaWorker ? { workerSeenAt: sql`now()` } : {}) };
  await db
    .insert(schema.backgroundStatus)
    .values({ id: 1, ...now })
    .onConflictDoUpdate({ target: schema.backgroundStatus.id, set: now });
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
