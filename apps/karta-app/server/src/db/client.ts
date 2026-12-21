import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import pg from "pg";
import * as schema from "./schema.js";

export type Db = NodePgDatabase<typeof schema> & { $client: pg.Pool };

/**
 * Runtime connection pool. `statement_timeout` is set on every connection from
 * configuration, never with ALTER ROLE (D-050), so one heavy tile query cannot
 * hold a connection for long. The time zone is UTC on every connection.
 */
export function createDb(url: string, statementTimeout: string): Db {
  const pool = new pg.Pool({
    connectionString: url,
    // UTC: timestamps rendered as text (tile properties) must not depend on the server's zone.
    options: `-c statement_timeout=${statementTimeout} -c TimeZone=UTC`,
    application_name: "karta-app",
  });
  // An idle connection the server ends (a restart, a failover) is reported here;
  // without a listener it would crash the process. The pool replaces it on the next query.
  pool.on("error", (err) => {
    console.warn(`database: idle connection closed: ${err.message}`);
  });
  return drizzle(pool, { schema, casing: "snake_case" });
}
