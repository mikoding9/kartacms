/**
 * Requests and tiles, counted as they are answered (D-183). This runs on the
 * tile path: a request adds to numbers that are already there, and nothing here
 * waits or asks the database (rule 2).
 */
import type { MiddlewareHandler } from "hono";
import { matchedRoutes } from "hono/route";
import type { TileCacheStatus } from "../tiles/types.js";
import type { Family, Sample } from "./text.js";

/** Upper bounds in seconds: from a cached tile to an answer someone gave up on. */
const BUCKETS = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10] as const;

const METHODS = new Set(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"]);

/** How a tile was made: a layer's mode, an uploaded raster's build, or the proxy. */
export type TileSource = "live" | "cached" | "published" | "raster" | "remote";
/** `none`: no tile cache was asked, or it could not be. */
type TileCache = TileCacheStatus | "none";
export type CountTile = (source: TileSource, cache?: TileCacheStatus | undefined) => void;

interface Series {
  statuses: Map<number, number>;
  /** Requests per bucket, not yet added up; the last one is +Inf. */
  buckets: number[];
  seconds: number;
}

/**
 * The pattern of the route a request was for, never its path: the first that
 * names the whole path. Failing that, the longest one that ends in `*`, such as
 * `/api/*` for a path that doesn't exist or `/*` for the panel.
 */
export function routePattern(routes: readonly { path: string }[]): string {
  let widest = "/*";
  for (const { path } of routes) {
    if (!path.endsWith("*")) return path;
    if (path.length > widest.length) widest = path;
  }
  return widest;
}

export function createRequestMetrics() {
  const routes = new Map<string, Map<string, Series>>();
  const tiles: Record<TileSource, Partial<Record<TileCache, number>>> = {
    live: { none: 0 },
    cached: { hit: 0, miss: 0, stale: 0, none: 0 },
    published: { none: 0 },
    raster: { none: 0 },
    remote: { none: 0 },
  };

  function series(route: string, method: string): Series {
    let methods = routes.get(route);
    if (!methods) {
      methods = new Map();
      routes.set(route, methods);
    }
    let found = methods.get(method);
    if (!found) {
      found = { statuses: new Map(), buckets: Array(BUCKETS.length + 1).fill(0), seconds: 0 };
      methods.set(method, found);
    }
    return found;
  }

  function observe(route: string, method: string, status: number, seconds: number): void {
    const s = series(route, METHODS.has(method) ? method : "other");
    s.statuses.set(status, (s.statuses.get(status) ?? 0) + 1);
    s.seconds += seconds;
    let i = 0;
    while (i < BUCKETS.length && seconds > (BUCKETS[i] as number)) i++;
    s.buckets[i] = (s.buckets[i] as number) + 1;
  }

  /** The time until the answer's headers: a stream or a large body goes on after it. */
  const middleware: MiddlewareHandler = async (c, next) => {
    const start = performance.now();
    await next();
    // A 503 for a client that has gone is no fault (D-250): 499, as nginx calls it.
    const gone = c.res.status === 503 && c.req.raw.signal.aborted;
    observe(
      routePattern(matchedRoutes(c)),
      c.req.method,
      gone ? 499 : c.res.status,
      (performance.now() - start) / 1000,
    );
  };

  const countTile: CountTile = (source, cache) => {
    const counts = tiles[source];
    const key: TileCache = cache ?? "none";
    counts[key] = (counts[key] ?? 0) + 1;
  };

  function families(): Family[] {
    const requests: Sample[] = [];
    const durations: Sample[] = [];
    for (const [route, methods] of routes) {
      for (const [method, s] of methods) {
        const labels = { route, method };
        for (const [status, value] of s.statuses) {
          requests.push({ labels: { ...labels, status: String(status) }, value });
        }
        let total = 0;
        s.buckets.forEach((n, i) => {
          total += n;
          const le = i < BUCKETS.length ? String(BUCKETS[i]) : "+Inf";
          durations.push({ suffix: "_bucket", labels: { ...labels, le }, value: total });
        });
        durations.push({ suffix: "_sum", labels, value: s.seconds });
        durations.push({ suffix: "_count", labels, value: total });
      }
    }
    return [
      {
        name: "karta_http_requests_total",
        help: "Requests answered, by route pattern, method and status.",
        type: "counter",
        samples: requests,
      },
      {
        name: "karta_http_request_duration_seconds",
        help: "Time from a request to the start of its answer.",
        type: "histogram",
        samples: durations,
      },
      {
        name: "karta_tiles_total",
        help: "Tiles answered, by how they were made and what the tile cache had.",
        type: "counter",
        samples: Object.entries(tiles).flatMap(([source, counts]) =>
          Object.entries(counts).map(([cache, value]) => ({ labels: { source, cache }, value })),
        ),
      },
    ];
  }

  return { middleware, observe, countTile, families };
}
