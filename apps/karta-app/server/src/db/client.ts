import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import pg from "pg";
import * as schema from "./schema.js";

export type Db = NodePgDatabase<typeof schema> & { $client: pg.Pool };
/** A transaction, where what must happen together is asked for together. */
export type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

/**
 * Runtime connection pool. `statement_timeout` is set on every connection from
 * configuration, never with ALTER ROLE (D-050), so one heavy tile query cannot
 * hold a connection for long. `poolMax` is KARTA_DB_POOL_MAX (D-210). The time zone is UTC on every connection.
 */
export function createDb(url: string, statementTimeout: string, poolMax = 10): Db {
  const pool = new pg.Pool(poolSettings(url, statementTimeout, poolMax));
  // An idle connection the server ends (a restart, a failover) is reported here;
  // without a listener it would crash the process. The pool replaces it on the next query.
  pool.on("error", (err) => {
    console.warn(`database: idle connection closed: ${err.message}`);
  });
  surviveLostConnections(pool);
  return drizzle(pool, { schema, casing: "snake_case" });
}

/**
 * The pool listens to a connection only while it is idle. One that is lost while a request holds
 * it (a transaction, a cached tile) would end the process; so its query fails, and only that.
 */
export function surviveLostConnections(pool: pg.Pool): void {
  pool.on("connect", (client) => client.on("error", () => {}));
}

export function poolSettings(url: string, statementTimeout: string, max: number): pg.PoolConfig {
  return {
    connectionString: url,
    // UTC: timestamps rendered as text (tile properties) must not depend on the server's zone.
    // ISO dates too: a map's display filter compares them as text (D-175).
    // No JIT: compiling a tile or a total took longer than it saved, most on a new connection.
    options: `-c statement_timeout=${statementTimeout} -c TimeZone=UTC -c DateStyle=ISO -c jit=off`,
    application_name: "karta-app",
    max,
    // Waiting for a free one ends in an error, not in a standstill.
    connectionTimeoutMillis: 30_000,
    // Longer than pg's 10 s, so that someone who looks around a map meets warm connections: the
    // first tile on a new one takes about 16 ms more. Not longer, because each holds some MB.
    idleTimeoutMillis: 60_000,
  };
}
