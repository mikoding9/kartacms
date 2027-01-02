import { getTableConfig, PgTable } from "drizzle-orm/pg-core";
import pg from "pg";
import { queueProblem } from "../jobs/workhorse-schema.js";
import * as schema from "./schema.js";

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

/** Every column this version uses, as `table.column` in the karta schema. */
const COLUMNS = Object.values(schema).flatMap((table) => {
  if (!(table instanceof PgTable)) return [];
  const { name, columns } = getTableConfig(table);
  return columns.map((column) => `${name}.${column.name}`);
});

/**
 * What the database lacks for this version: a column, or the job queue and the rights on it.
 * Undefined when it has all. Any role may ask.
 */
export async function missingFrom(url: string): Promise<string | undefined> {
  const client = new pg.Client({ connectionString: url, connectionTimeoutMillis: 5_000 });
  try {
    await client.connect();
    const { rows } = await client.query<{ name: string }>(
      `select c.relname || '.' || a.attname as name
       from pg_attribute a
       join pg_class c on c.oid = a.attrelid
       join pg_namespace n on n.oid = c.relnamespace
       where n.nspname = 'karta' and a.attnum > 0 and not a.attisdropped`,
    );
    const present = new Set(rows.map((r) => r.name));
    const column = COLUMNS.find((c) => !present.has(c));
    return column === undefined ? await queueProblem(client) : `karta.${column} is missing`;
  } finally {
    await client.end().catch(() => {});
  }
}

/**
 * Waits until the database has the tables of this version, for a replica that
 * doesn't migrate itself (D-185): on an install or an upgrade it may start
 * before the one that does. Throws when they don't come, so that whatever
 * started the process starts it again.
 */
export async function waitForSchema(
  url: string,
  options: Pick<WaitOptions, "timeoutMs" | "log" | "sleep" | "now"> & {
    /** For tests. */
    missing?: (url: string) => Promise<string | undefined>;
  } = {},
): Promise<void> {
  const {
    timeoutMs = DATABASE_WAIT_MS,
    log = () => {},
    missing = missingFrom,
    sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    now = Date.now,
  } = options;
  const deadline = now() + timeoutMs;
  let logged = false;
  for (;;) {
    const lack = await missing(url);
    if (lack === undefined) {
      if (logged) log("The database is migrated.");
      return;
    }
    if (now() >= deadline) {
      throw new Error(
        `The database is not migrated to this version: ${lack}. ` +
          "Start a karta-app of this version with KARTA_MIGRATE_ON_START=true first.",
      );
    }
    if (!logged) {
      log(
        `Waiting for another karta-app to migrate the database (${lack}), up to ${timeoutMs / 1000} s.`,
      );
      logged = true;
    }
    await sleep(2_000);
  }
}
