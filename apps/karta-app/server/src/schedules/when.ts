/** When a schedule is due (D-176). Everything is UTC, so summer time never skips or repeats a run. */
import type * as schema from "../db/schema.js";

type Row = typeof schema.layerSchedules.$inferSelect;
export type Timing = Pick<Row, "every" | "atMinute" | "atHour" | "onWeekday">;

const HOUR_MS = 60 * 60_000;

/** The first time after `after`; null for one that runs only when asked. */
export function nextRun(timing: Timing, after: Date): Date | null {
  const { every, atMinute, atHour, onWeekday } = timing;
  if (every === null) return null;
  const next = new Date(after);
  next.setUTCMinutes(atMinute, 0, 0);
  if (every === "hour") {
    return next > after ? next : new Date(next.getTime() + HOUR_MS);
  }
  next.setUTCHours(atHour);
  if (every === "week") {
    // JavaScript's Sunday is 0, ISO's 7.
    next.setUTCDate(next.getUTCDate() + ((onWeekday - next.getUTCDay() + 7) % 7));
  }
  if (next <= after) next.setUTCDate(next.getUTCDate() + (every === "week" ? 7 : 1));
  return next;
}
