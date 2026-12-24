/**
 * The maintenance loop (D-155): a few passes over the records, one replica at a
 * time. It is in karta-app and not in the worker's cleanup because a lost job
 * often means the worker or Hatchet is in trouble.
 */
import pg from "pg";

/** Key of the advisory lock held during a round. Any fixed bigint, unlike the other locks'. */
const MAINTENANCE_LOCK_KEY = "7205759403792804";
/** The schedules' own (D-176). */
export const SCHEDULE_LOCK_KEY = "7205759403792805";

const FIRST_DELAY_MS = 60_000;
const INTERVAL_MS = 10 * 60_000;

/** Takes the lock and resolves to its release, or to null when another replica has it. */
export type TryLock = () => Promise<(() => Promise<void>) | null>;

/**
 * A lock on a connection of its own, opened for one round: closing it releases
 * the lock whatever happened, and it needs none of the pool's connections.
 */
export function advisoryLock(
  url: string,
  { key = MAINTENANCE_LOCK_KEY, name = "maintenance" }: { key?: string; name?: string } = {},
): TryLock {
  return async () => {
    const client = new pg.Client({
      connectionString: url,
      application_name: `karta-app ${name}`,
      connectionTimeoutMillis: 10_000,
      keepAlive: true,
    });
    // A connection lost during a round only gives the lock up early: every change
    // the passes make is guarded, so a second replica starting then is harmless.
    client.on("error", () => {});
    const release = () => client.end().catch(() => {});
    try {
      await client.connect();
      const { rows } = await client.query<{ locked: boolean }>(
        "select pg_try_advisory_lock($1) as locked",
        [key],
      );
      if (rows[0]?.locked) return release;
    } catch (e) {
      await release();
      throw e;
    }
    await release();
    return null;
  };
}

export interface MaintenanceOptions {
  lock: TryLock;
  /** The passes by name, run in order. One that fails is logged; the others still run. */
  tasks: Record<string, (signal: AbortSignal) => Promise<unknown>>;
  log?: ((message: string) => void) | undefined;
  firstDelayMs?: number | undefined;
  /** From the end of one round to the start of the next, so rounds never overlap. */
  intervalMs?: number | undefined;
}

export interface Maintenance {
  /** Starts no more rounds, asks the one under way to stop, and waits for it. */
  stop(): Promise<void>;
}

export function startMaintenance(options: MaintenanceOptions): Maintenance {
  const log = options.log ?? (() => {});
  const intervalMs = options.intervalMs ?? INTERVAL_MS;
  const stopping = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  let round: Promise<void> = Promise.resolve();

  async function run(): Promise<void> {
    try {
      const release = await options.lock();
      if (!release) return;
      try {
        for (const [name, task] of Object.entries(options.tasks)) {
          if (stopping.signal.aborted) break;
          try {
            await task(stopping.signal);
          } catch (e) {
            log(`Maintenance: ${name} failed: ${reason(e)}`);
          }
        }
      } finally {
        await release();
      }
    } catch (e) {
      log(`Maintenance skipped: ${reason(e)}`);
    }
  }

  function schedule(delayMs: number): void {
    if (stopping.signal.aborted) return;
    timer = setTimeout(() => {
      round = run().then(() => schedule(intervalMs));
    }, delayMs);
    timer.unref();
  }

  schedule(options.firstDelayMs ?? FIRST_DELAY_MS);
  return {
    async stop() {
      stopping.abort();
      clearTimeout(timer);
      await round;
    },
  };
}

/** The message, or that of the driver's error behind it: drizzle's own only repeats the query. */
export function reason(error: unknown): string {
  const cause = error instanceof Error && error.cause ? error.cause : error;
  return cause instanceof Error ? cause.message : String(cause);
}
