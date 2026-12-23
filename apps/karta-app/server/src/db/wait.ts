import pg from "pg";

/** How long karta-app waits for PostgreSQL at start (D-144). */
export const DATABASE_WAIT_MS = 120_000;

// Errors that mean "not reachable yet": nothing listening, a name the network
// does not know yet, a timeout, or a server still starting or shutting down.
const TRANSIENT_CODES = new Set([
  "ECONNREFUSED",
  "ECONNRESET",
  "ENOTFOUND",
  "EAI_AGAIN",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "ETIMEDOUT",
  "57P03", // cannot_connect_now: starting up, shutting down, in recovery
]);

/** True when connecting may succeed later; false for a wrong password, a missing database… */
export function isTransientConnectError(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  if (typeof code === "string" && TRANSIENT_CODES.has(code)) return true;
  // pg reports a connection timeout and a socket closed mid-handshake as plain errors.
  const message = error instanceof Error ? error.message : "";
  return /timeout|Connection terminated/i.test(message);
}

export interface WaitOptions {
  timeoutMs?: number;
  log?: (message: string) => void;
  /** For tests. */
  connect?: (url: string) => Promise<void>;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

async function connectOnce(url: string): Promise<void> {
  const client = new pg.Client({ connectionString: url, connectionTimeoutMillis: 5_000 });
  try {
    await client.connect();
    await client.query("select 1");
  } finally {
    await client.end().catch(() => {});
  }
}

/**
 * Waits until PostgreSQL answers at `url`, so karta-app may start before the
 * database (D-144). Errors that waiting cannot fix (a refused password, a
 * missing database) and the last error after the timeout are thrown as is.
 * The URL is never logged: it holds a password.
 */
export async function waitForDatabase(url: string, options: WaitOptions = {}): Promise<void> {
  const {
    timeoutMs = DATABASE_WAIT_MS,
    log = () => {},
    connect = connectOnce,
    sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    now = Date.now,
  } = options;
  const deadline = now() + timeoutMs;
  let delay = 500;
  let logged = false;
  for (;;) {
    try {
      await connect(url);
      if (logged) log("PostgreSQL answers.");
      return;
    } catch (error) {
      if (!isTransientConnectError(error) || now() + delay > deadline) throw error;
      if (!logged) {
        log(`Waiting for PostgreSQL (${(error as Error).message}), up to ${timeoutMs / 1000} s.`);
        logged = true;
      }
      await sleep(delay);
      delay = Math.min(delay * 2, 5_000);
    }
  }
}
