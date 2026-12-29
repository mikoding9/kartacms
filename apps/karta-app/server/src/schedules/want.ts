/** Asking for a run of a made layer (D-253): it has a schedule without an address, always. */
import { eq, sql } from "drizzle-orm";
import * as schema from "../db/schema.js";
import type { DbOrTx } from "../jobs/service.js";
import { databaseNow, isStopped } from "./state.js";
import { nextRun } from "./when.js";

const s = schema.layerSchedules;

/**
 * With `now`, a round takes the layer as soon as it can: at once, or when the run under
 * way has ended. A schedule that failures have turned off goes on again, and with `follow`
 * also one that a person has turned off, since following needs it. The caller holds the
 * layer's row.
 */
export async function wantRun(
  tx: DbOrTx,
  layerId: string,
  userId: string,
  { now, follow }: { now: boolean; follow: boolean },
): Promise<void> {
  await tx.insert(s).values({ layerId, setBy: userId }).onConflictDoNothing();
  const [row] = await tx.select().from(s).where(eq(s.layerId, layerId)).for("update");
  if (!row) throw new Error("A made layer has no schedule.");
  const enable = !row.enabled && (follow || isStopped(row));
  // One that has no job yet reads the recipe when its turn comes.
  const comes = row.runRequestedAt !== null || (row.runId !== null && row.jobId === null);
  await tx
    .update(s)
    .set({
      setBy: userId,
      updatedAt: new Date(),
      ...(enable
        ? { enabled: true, failures: 0, nextRunAt: nextRun(row, await databaseNow(tx)) }
        : {}),
      // Also one that is on its way for another reason: a pause leaves what a person asked for.
      ...(now ? { runByHand: true } : {}),
      ...(now && !comes ? { runRequestedAt: sql`now()` } : {}),
    })
    .where(eq(s.layerId, layerId));
}
