/**
 * Whether the column that an admin chose as the key of a view tells its rows apart. A view,
 * a materialized view and a foreign table have no primary key, so nothing in the database
 * says so, and a key that repeats shows the wrong feature in popups and selections.
 *
 * It only reads (rule 1), with the names quoted as identifiers (rule 14), under a short
 * time limit of its own: a large view is not counted to the end, and is then not checked.
 */
import { sql } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { pgError } from "../db/errors.js";

/** `not_checked`: the count took too long, or the column's type can't be compared. */
export const KEY_CHECKS = ["unique", "repeats", "not_checked"] as const;
export type KeyCheck = (typeof KEY_CHECKS)[number];

export const KEY_CHECK_TIMEOUT_MS = 3000;

export interface KeyCheckResult {
  status: KeyCheck;
  /** With `repeats`: all rows, and those beyond the first of each value, or without one. */
  rows?: number;
  extra?: number;
}

export async function checkKey(
  db: Db,
  source: { schema: string; table: string; column: string },
  timeoutMs = KEY_CHECK_TIMEOUT_MS,
): Promise<KeyCheckResult> {
  const column = sql.identifier(source.column);
  try {
    return await db.transaction(async (tx) => {
      // Ends with the transaction; a setting takes no parameter, and this is a whole number.
      await tx.execute(
        sql.raw(`set local statement_timeout = ${Math.max(1, Math.trunc(timeoutMs))}`),
      );
      const counted = await tx.execute<{ rows: string; values: string }>(sql`
        select count(*) as rows, count(distinct ${column}) as values
        from ${sql.identifier(source.schema)}.${sql.identifier(source.table)}
      `);
      const rows = Number(counted.rows[0]?.rows ?? 0);
      // A row without a value has no key either: count(distinct) leaves it out.
      const extra = rows - Number(counted.rows[0]?.values ?? 0);
      return extra > 0 ? { status: "repeats", rows, extra } : { status: "unique" };
    });
  } catch (e) {
    // Too slow (57014), or a type without equality: registering goes on as it did before.
    if (pgError(e)) return { status: "not_checked" };
    throw e;
  }
}

/** For the person who chose the column. */
export function keyRepeatsMessage(
  source: { schema: string; table: string; column: string },
  result: KeyCheckResult,
): string {
  const n = result.extra ?? 0;
  return (
    `The column ${source.column} does not tell the rows of ${source.schema}.${source.table} apart: ` +
    `${n} of ${result.rows ?? n} ${n === 1 ? "row repeats" : "rows repeat"} a value or ${n === 1 ? "has" : "have"} none. ` +
    "Popups and selections would show the wrong feature. Choose a column whose values are unique."
  );
}
