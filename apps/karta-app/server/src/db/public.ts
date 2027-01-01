/**
 * The connections for what anyone may ask for (D-223): tiles, features, search,
 * totals, the catalogue. They are a part of KARTA_DB_POOL_MAX with a queue in
 * front, so that such requests never take the connections that sign-in, the
 * panel and the jobs need. Each has a shorter `statement_timeout`, set when it
 * is opened, so no query needs a round trip more (D-044).
 *
 * Nothing that holds one of these connections may ask for a second.
 */
import { drizzle } from "drizzle-orm/node-postgres";
import pg from "pg";
import { asker } from "../net/asker.js";
import { ClientGoneError, FairQueue, type FairQueueObserver } from "../net/fair-queue.js";
import { Canceller } from "./cancel.js";
import { type Db, poolSettings } from "./client.js";
import * as schema from "./schema.js";

/** How many of the connections are for public queries: about seven of ten, and never all. */
export function publicShare(poolMax: number): number {
  return poolMax - Math.ceil(poolMax * 0.3);
}

export interface PublicDbOptions {
  max: number;
  /** The longest a query may take, and the longest it may wait for its turn. */
  timeoutMs: number;
  /** KARTA_DB_STATEMENT_TIMEOUT, when that is shorter. */
  statementTimeout: string;
  queueObserver?: FairQueueObserver | undefined;
  /** Another pool of the same role, to end the queries of clients that have gone (D-250). */
  cancelOver?: pg.Pool | undefined;
}

const UNITS: Record<string, number> = { ms: 1, s: 1000, min: 60_000 };

/** "30s", "500ms", "2min" or bare milliseconds; 0 is no limit, as in PostgreSQL. */
function toMs(timeout: string): number {
  const [, n = "0", unit = "ms"] = /^(\d+)(ms|s|min)?$/.exec(timeout) ?? [];
  return Number(n) * (UNITS[unit] ?? 1) || Number.POSITIVE_INFINITY;
}

const ignore = () => {};

/** Every way to a connection leads through `connect`: a query, a statement, a transaction. */
function queueFor(pool: pg.Pool, queue: FairQueue, canceller: Canceller | undefined): void {
  const open = pool.connect.bind(pool) as () => Promise<pg.PoolClient>;
  async function inTurn(): Promise<pg.PoolClient> {
    const who = asker();
    const signal = who?.signal();
    const leave = await queue.enter(who?.address ?? "", signal);
    let client: pg.PoolClient;
    try {
      client = await open();
    } catch (e) {
      leave();
      throw e;
    }
    if (who?.stops && signal?.aborted) {
      client.release();
      leave();
      throw new ClientGoneError();
    }
    const release = client.release;
    const giveBack = (e?: Error | boolean) => {
      release(e);
      leave();
    };
    let cancelled: Canceller | undefined;
    const gone = () => {
      cancelled = canceller;
      canceller?.cancel(client);
    };
    if (canceller && who?.stops) signal?.addEventListener("abort", gone, { once: true });
    client.release = (e) => {
      signal?.removeEventListener("abort", gone);
      if (!cancelled) return giveBack(e);
      // A cancelled query is an error, but its connection is as good as before. Should it
      // break while this waits, the pool sees that itself; unheard, it would end the process.
      client.on("error", ignore);
      void cancelled.settled(client).then((known) => {
        giveBack(!known);
        client.off("error", ignore);
      });
    };
    return client;
  }
  type Done = (e: Error | undefined, client: pg.PoolClient | undefined, done: () => void) => void;
  pool.connect = ((done?: Done) => {
    const client = inTurn();
    if (!done) return client;
    client.then(
      (c) => done(undefined, c, c.release),
      (e: Error) => done(e, undefined, () => {}),
    );
  }) as pg.Pool["connect"];
  // The pool itself never has more to do than it has connections.
  Object.defineProperty(pool, "waitingCount", { get: () => queue.waiting });
}

export function createPublicDb(url: string, options: PublicDbOptions): Db {
  const { max, timeoutMs, statementTimeout, queueObserver } = options;
  const queue = new FairQueue({ slots: max, maxWaitMs: timeoutMs, observer: queueObserver });
  const timeout = `${Math.min(timeoutMs, toMs(statementTimeout))}ms`;
  const canceller = options.cancelOver && new Canceller(options.cancelOver);
  const pool = new pg.Pool({
    ...poolSettings(url, timeout, max),
    ...(canceller && { onConnect: (client) => canceller.meet(client) }),
  });
  queueFor(pool, queue, canceller);
  pool.on("error", (err) => {
    console.warn(`database: idle connection closed: ${err.message}`);
  });
  return drizzle(pool, { schema, casing: "snake_case" });
}
