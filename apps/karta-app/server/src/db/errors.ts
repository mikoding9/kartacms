import { DatabaseError } from "pg";

/** The driver's error, through drizzle's wrapper (it keeps it as `cause`). */
export function pgError(e: unknown): DatabaseError | undefined {
  for (let cur: unknown = e; cur; cur = cur instanceof Error ? cur.cause : undefined) {
    if (cur instanceof DatabaseError) return cur;
  }
  return undefined;
}
