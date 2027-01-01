/** What a schedule's row says of it, for everything that reads one. */
import { sql } from "drizzle-orm";
import type * as schema from "../db/schema.js";
import type { DbOrTx } from "../jobs/service.js";

export type ScheduleRow = typeof schema.layerSchedules.$inferSelect;

/** After this many failures in a row a schedule stops (D-176). */
export const MAX_FAILURES = 10;

/** Turned off by failures, not by a person: saving a schedule clears them. */
export const isStopped = (row: Pick<ScheduleRow, "enabled" | "failures">): boolean =>
  !row.enabled && row.failures >= MAX_FAILURES;

/** The database's time: every replica then agrees on what is due. */
export async function databaseNow(tx: DbOrTx): Promise<Date> {
  const { rows } = await tx.execute<{ ms: number }>(
    sql`select (extract(epoch from now()) * 1000)::float8 as ms`,
  );
  return new Date(rows[0]?.ms ?? Date.now());
}
