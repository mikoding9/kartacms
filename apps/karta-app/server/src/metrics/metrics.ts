/**
 * `GET /api/metrics` (D-183), in Prometheus form, for whoever has
 * KARTA_METRICS_TOKEN. No label holds a name, an address or a key: only route
 * patterns, methods, statuses and fixed words, so the number of series is bounded.
 */
import { createHash, timingSafeEqual } from "node:crypto";
import type { Context, MiddlewareHandler } from "hono";
import type { CatalogCache } from "../catalog/cache.js";
import type { ServerRoles } from "../config.js";
import type { Db } from "../db/client.js";
import { errorJson } from "../errors.js";
import { VERSION } from "../version.js";
import { createSourceReader, databaseSources } from "./database.js";
import { createProcessMetrics } from "./process.js";
import type { createPublicQueueMetrics } from "./public-queue.js";
import { type CountTile, createRequestMetrics } from "./requests.js";
import { type Family, METRICS_TYPE, metricsText } from "./text.js";

export interface Metrics {
  /** Counts and times every request; mounted before everything else. */
  middleware: MiddlewareHandler;
  /** For the tile routes. */
  countTile: CountTile;
  handler: (c: Context) => Promise<Response>;
}

export interface MetricsOptions {
  token: string;
  role: ServerRoles;
  db: Db;
  /** The connections for public queries (D-223): counted with the others. */
  publicDb?: Db | undefined;
  publicQueueMetrics?: ReturnType<typeof createPublicQueueMetrics> | undefined;
  catalog: Pick<CatalogCache, "ageMs" | "listening">;
  /** KARTA_STORAGE_MAX_BYTES (D-263). */
  storageMaxBytes?: number | undefined;
  log: (message: string) => void;
}

/** Digests, so that neither the time nor the length tells how close a guess is. */
const digest = (text: string) => createHash("sha256").update(text).digest();

/** Whether the request carries the token as a bearer token, in constant time. */
export function bearerMatches(expected: Buffer, authorization: string | undefined): boolean {
  const given = /^bearer +(\S+)$/i.exec(authorization?.trim() ?? "")?.[1];
  return timingSafeEqual(expected, digest(given ?? "")) && given !== undefined;
}

export function createMetrics(options: MetricsOptions): Metrics {
  const { role, db, catalog } = options;
  const expected = digest(options.token);
  const requests = createRequestMetrics();
  const process = createProcessMetrics();
  // The replicas with /api and those in the background run the jobs, schedules and
  // webhooks; a tiles replica leaves their numbers to them, and its pool to the tiles.
  const readDatabase =
    role.api || role.background
      ? createSourceReader(databaseSources(db, { storageMaxBytes: options.storageMaxBytes }), {
          log: options.log,
        })
      : async () => [];

  function own(): Family[] {
    const pools = [db, ...(options.publicDb ? [options.publicDb] : [])].map((d) => d.$client);
    const sum = (of: (pool: Db["$client"]) => number) => pools.reduce((n, p) => n + of(p), 0);
    const idle = sum((p) => p.idleCount);
    const families: Family[] = [
      {
        name: "karta_build_info",
        help: "The version and role of this replica; always 1.",
        type: "gauge",
        samples: [{ labels: { version: VERSION, role: role.name }, value: 1 }],
      },
      {
        name: "karta_db_pool_connections",
        help: "Connections of this replica's pool, by state.",
        type: "gauge",
        samples: [
          { labels: { state: "used" }, value: sum((p) => p.totalCount) - idle },
          { labels: { state: "idle" }, value: idle },
        ],
      },
      {
        name: "karta_db_pool_max_connections",
        help: "The most connections the pool opens.",
        type: "gauge",
        samples: [{ value: sum((p) => p.options.max) }],
      },
      {
        name: "karta_db_pool_waiting",
        help: "Queries waiting for a connection.",
        type: "gauge",
        samples: [{ value: sum((p) => p.waitingCount) }],
      },
    ];
    if (options.publicDb && options.publicQueueMetrics) {
      families.push(...options.publicQueueMetrics.families(options.publicDb.$client.waitingCount));
    }
    // Without tiles a replica keeps no catalogue: it loads one when asked, so its age says nothing.
    if (role.tiles) {
      const age = catalog.ageMs();
      families.push(
        {
          name: "karta_catalog_age_seconds",
          help: "Time since the catalogue in memory was read. It is read again when a request finds it older than KARTA_CATALOG_TTL_SECONDS.",
          type: "gauge",
          samples: age === undefined ? [] : [{ value: age / 1000 }],
        },
        {
          name: "karta_catalog_listening",
          help: "Whether the connection that tells of changes to the catalogue is up.",
          type: "gauge",
          samples: [{ value: catalog.listening ? 1 : 0 }],
        },
      );
    }
    return families;
  }

  return {
    middleware: requests.middleware,
    countTile: requests.countTile,
    async handler(c) {
      c.header("Cache-Control", "no-store");
      if (!bearerMatches(expected, c.req.header("authorization"))) {
        c.header("WWW-Authenticate", "Bearer");
        return c.json(
          errorJson("invalid_token", "Send KARTA_METRICS_TOKEN as a bearer token."),
          401,
        );
      }
      // Read before the queries below, which use the pool themselves.
      const families = [...own(), ...requests.families(), ...process()];
      families.push(...(await readDatabase()));
      return c.body(metricsText(families), 200, { "Content-Type": METRICS_TYPE });
    },
  };
}
