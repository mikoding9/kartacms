/** better-auth's log, without the values of its queries (D-223): session tokens, email addresses. */
import { errorForLog, reason } from "../reason.js";

export function authLogger(log: (message: string) => void) {
  return {
    logger: {
      // Of what comes with a message only errors, by their reason: the rest may be anything.
      log(_level: string, message: string, ...args: unknown[]): void {
        const errors = args.filter((a) => a instanceof Error).map(reason);
        log(`sign-in: ${[reason(message), ...errors].join(": ")}`);
      },
    },
    onAPIError: {
      /** Instead of better-auth's own, which logs whole errors. A refusal is no fault. */
      onError(error: unknown): void {
        const { statusCode } = (error ?? {}) as { statusCode?: unknown };
        if (typeof statusCode === "number" && statusCode < 500) return;
        log(`sign-in: ${errorForLog(error)}`);
      },
    },
  };
}
