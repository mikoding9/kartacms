/**
 * What a log says of an error (D-223): why, and where in the code, never the
 * values of a query. drizzle's message repeats the whole query with them, among
 * them session tokens and email addresses; PostgreSQL repeats some in its own.
 */
import { DatabaseError } from "pg";

const NO_QUERY = "A query failed.";
const FAILED_QUERY = /Failed query:[\s\S]*/;
const MAX_CAUSES = 10;

/** One error's own message without a query's values; empty when it has none to give. */
function ownMessage(error: unknown): string {
  if (!(error instanceof Error)) return String(error).replace(FAILED_QUERY, NO_QUERY);
  const { code } = error as { code?: unknown };
  // Class 22 is about a value, which stands in quotes.
  const text =
    error instanceof DatabaseError && error.code?.startsWith("22")
      ? error.message.replace(/"[\s\S]*"/, "…")
      : error.message.replace(FAILED_QUERY, NO_QUERY);
  return text.trim() || (typeof code === "string" ? code : "");
}

/** The messages of an error and of each cause behind it. */
export function reasons(error: unknown): string[] {
  const chain: unknown[] = [error];
  for (let e = error; e instanceof Error && e.cause && chain.length < MAX_CAUSES; ) {
    e = e.cause;
    if (chain.includes(e)) break;
    chain.push(e);
  }
  const all = chain.map(ownMessage).filter((m) => m !== "");
  // What stands behind the failed query says more than that one failed.
  const told = all.filter((m, i) => m !== NO_QUERY || i === all.length - 1);
  return told.length > 0 ? told : [error instanceof Error ? error.name : "Unknown error"];
}

/** The last of them: the driver's, behind a failed query. */
export function reason(error: unknown): string {
  return reasons(error).at(-1) ?? "Unknown error";
}

function databaseError(error: unknown): DatabaseError | undefined {
  let e = error;
  for (let i = 0; e instanceof Error && i < MAX_CAUSES; i++) {
    if (e instanceof DatabaseError) return e;
    e = e.cause;
  }
  return undefined;
}

/** An error that nobody expected, for the log: instead of the whole object. */
export function errorForLog(error: unknown): string {
  const name = error instanceof Error ? error.name : typeof error;
  const db = databaseError(error);
  const which = [db?.code, db?.constraint ?? db?.column ?? db?.table].filter(Boolean).join(", ");
  const frames = (error instanceof Error ? (error.stack ?? "") : "")
    .split("\n")
    .filter((line) => /^\s+at /.test(line));
  return [`${name}: ${reasons(error).join(": ")}${which ? ` (${which})` : ""}`, ...frames].join(
    "\n",
  );
}
