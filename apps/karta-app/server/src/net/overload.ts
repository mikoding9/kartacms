import type { Context } from "hono";
import { pgError } from "../db/errors.js";
import type { ErrorDoc } from "../openapi/types.js";
import { ClientGoneError, TooBusyError } from "./fair-queue.js";

/** Seconds until it is worth asking again. */
const RETRY_AFTER = "5";

/** Whether the error, or one behind it (drizzle wraps them), says that no turn came. */
export function noTurn(error: unknown): TooBusyError | ClientGoneError | undefined {
  for (let e: unknown = error; e; e = e instanceof Error ? e.cause : undefined) {
    if (e instanceof TooBusyError || e instanceof ClientGoneError) return e;
  }
  return undefined;
}

/**
 * What a 503 says when the database has too much to do (D-223), with its headers
 * set; undefined for any other error. None is a fault of the server's, so none
 * belongs in its log.
 */
export function overloaded(
  c: Context,
  error: unknown,
): { code: string; message: string } | undefined {
  const timedOut = pgError(error)?.code === "57014";
  if (!timedOut && !noTurn(error)) return undefined;
  c.header("Cache-Control", "no-store");
  c.header("Retry-After", RETRY_AFTER);
  return timedOut
    ? {
        code: "query_timed_out",
        message: "This took the database too long. Zoom in, or ask for less at once.",
      }
    : { code: "server_busy", message: "Too much is asked for just now. Try again in a moment." };
}

export const serverBusy: ErrorDoc = {
  status: 503,
  code: "server_busy",
  when: "Too many requests wait for the database (D-223); `Retry-After` says when to try again.",
};

/** For the OpenAPI description of a public route that reads the database. */
export const overloadErrors: ErrorDoc[] = [
  serverBusy,
  {
    status: 503,
    code: "query_timed_out",
    when: "It took longer than `KARTA_PUBLIC_QUERY_TIMEOUT_SECONDS`; ask for less.",
  },
];
