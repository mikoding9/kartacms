/** When the background work last ran (D-185): written by each round, read by the panel and the metrics. */
import { sql } from "drizzle-orm";
import type { Db } from "../db/client.js";
import * as schema from "../db/schema.js";

/** Rounds run each minute: after this long without one, something is wrong. */
const STALLED_AFTER_SECONDS = 5 * 60;

export interface BackgroundStatus {
  lastRoundAt: Date | null;
  stalled: boolean;
}

export interface BackgroundStatusService {
  get(): Promise<BackgroundStatus>;
}

export async function recordRound(db: Db): Promise<void> {
  await db
    .insert(schema.backgroundStatus)
    .values({ id: 1, lastRoundAt: sql`now()` })
    .onConflictDoUpdate({
      target: schema.backgroundStatus.id,
      set: { lastRoundAt: sql`now()` },
    });
}

export function createBackgroundStatusService(db: Db): BackgroundStatusService {
  const b = schema.backgroundStatus;
  return {
    async get() {
      const [row] = await db
        .select({
          lastRoundAt: b.lastRoundAt,
          stalled: sql<boolean>`coalesce(${b.lastRoundAt}, ${b.createdAt})
            < now() - make_interval(secs => ${STALLED_AFTER_SECONDS})`,
        })
        .from(b);
      return row ?? { lastRoundAt: null, stalled: true };
    },
  };
}
