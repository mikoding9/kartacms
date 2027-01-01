/** `GET /api/metrics` (D-183): who may read it, what it says, and what it never says. */
import { Hono } from "hono";
import { describe, expect, it, vi } from "vitest";
import { parseServerRoles } from "../config.js";
import type { Db } from "../db/client.js";
import { ClientGoneError, FairQueue, TooBusyError } from "../net/fair-queue.js";
import { createSourceReader } from "./database.js";
import { createMetrics, type MetricsOptions } from "./metrics.js";
import { createPublicQueueMetrics } from "./public-queue.js";
import { createRequestMetrics, routePattern } from "./requests.js";
import { metricsText } from "./text.js";

const TOKEN = "metrics-token-for-tests";
const auth = { headers: { authorization: `Bearer ${TOKEN}` } };

/** A database that answers each query with these rows, or fails. */
function fakeDb(rows: () => Record<string, unknown>[]): Db {
  const tx = { execute: async () => ({ rows: rows() }) };
  return {
    $client: { totalCount: 4, idleCount: 3, waitingCount: 1, options: { max: 10 } },
    transaction: async (work: (t: unknown) => unknown) => work(tx),
  } as unknown as Db;
}

function make(
  role = "all",
  db = fakeDb(() => []),
  publicMetrics?: Pick<MetricsOptions, "publicDb" | "publicQueueMetrics">,
) {
  const log = vi.fn();
  const catalog = { ageMs: () => 1500, listening: true };
  const metrics = createMetrics({
    token: TOKEN,
    role: parseServerRoles(role),
    db,
    catalog,
    log,
    ...publicMetrics,
  });
  const app = new Hono();
  app.use("*", metrics.middleware);
  app.get("/api/metrics", metrics.handler);
  const api = new Hono();
  api.use("*", async (c, next) => {
    if (c.req.header("x-refuse")) return c.json({}, 401);
    await next();
  });
  api.get("/layers/:id", (c) => c.json({}));
  api.get("/broken/:id", () => {
    throw new Error("broken");
  });
  api.onError((_, c) => c.json({}, 500));
  app.route("/api", api);
  app.all("/api/*", (c) => c.json({}, 404));
  app.get("*", (c) => c.text("page"));
  return { app, metrics, log };
}

const scrape = async (app: Hono) => (await app.request("/api/metrics", auth)).text();

describe("GET /api/metrics", () => {
  it("needs the token, as a bearer token", async () => {
    const { app } = make();
    for (const authorization of ["", "Bearer", `Bearer ${TOKEN}x`, `Basic ${TOKEN}`, TOKEN]) {
      const res = await app.request("/api/metrics", { headers: { authorization } });
      expect(res.status, authorization).toBe(401);
      expect(res.headers.get("www-authenticate")).toBe("Bearer");
      expect(await res.text()).not.toContain("karta_");
    }
    expect((await app.request(`/api/metrics?token=${TOKEN}`)).status).toBe(401);
    const res = await app.request("/api/metrics", auth);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("text/plain; version=0.0.4; charset=utf-8");
    expect(res.headers.get("cache-control")).toBe("no-store");
  });

  it("counts requests by route pattern, method and status, never by path", async () => {
    const { app } = make();
    await app.request("/api/layers/secret-one");
    await app.request("/api/layers/secret-two");
    await app.request("/api/layers/secret-two", { headers: { "x-refuse": "1" } });
    await app.request("/api/broken/secret-three");
    await app.request("/api/secret-four");
    await app.request("/secret-five");
    await app.request("/api/secret-six", { method: "PROPFIND" });
    const text = await scrape(app);
    expect(text).not.toContain("secret");
    const requests = text.split("\n").filter((l) => l.startsWith("karta_http_requests_total"));
    expect(requests).toEqual([
      'karta_http_requests_total{route="/api/layers/:id",method="GET",status="200"} 2',
      'karta_http_requests_total{route="/api/layers/:id",method="GET",status="401"} 1',
      'karta_http_requests_total{route="/api/broken/:id",method="GET",status="500"} 1',
      'karta_http_requests_total{route="/api/*",method="GET",status="404"} 1',
      'karta_http_requests_total{route="/api/*",method="other",status="404"} 1',
      'karta_http_requests_total{route="/*",method="GET",status="200"} 1',
    ]);
    expect(text).toContain(
      'karta_http_request_duration_seconds_count{route="/api/layers/:id",method="GET"} 3',
    );
  });

  it("says each family once, with HELP and TYPE before its samples, in lines Prometheus reads", async () => {
    const { app } = make(
      "all",
      fakeDb(() => [{ type: "export", state: "failed", n: 2, ok: 1, failing: 0, stopped: 0 }]),
    );
    const text = await scrape(app);
    expect(text.endsWith("\n")).toBe(true);
    const seen = new Set<string>();
    let family = "";
    for (const l of text.trimEnd().split("\n")) {
      const help = /^# HELP (\S+) \S/.exec(l);
      if (help) {
        family = help[1] ?? "";
        expect(seen.has(family), family).toBe(false);
        seen.add(family);
        continue;
      }
      if (l.startsWith("# TYPE ")) {
        expect(l).toMatch(new RegExp(`^# TYPE ${family} (counter|gauge|histogram)$`));
        continue;
      }
      expect(l).toMatch(/^[a-z_]\w*(\{(\w+="[^"\n]*",?)+\})? -?(\d[\d.]*(e[+-]?\d+)?|\+Inf|NaN)$/i);
      expect(l.startsWith(family), l).toBe(true);
    }
    for (const name of [
      "karta_build_info",
      "karta_http_requests_total",
      "karta_tiles_total",
      "karta_jobs",
      "karta_schedules",
      "karta_webhook_messages_waiting",
      "karta_metrics_source_up",
      "karta_catalog_age_seconds",
      "process_resident_memory_bytes",
      "nodejs_eventloop_lag_p99_seconds",
    ]) {
      // The first scrape has no finished request of its own yet.
      if (name !== "karta_http_requests_total") expect(seen, name).toContain(name);
    }
    expect(text).toContain('karta_jobs{type="export",state="failed"} 2');
    expect(text).toContain("karta_catalog_age_seconds 1.5");
    expect(text).toContain('karta_db_pool_connections{state="used"} 1');
    expect(text).toContain("karta_db_pool_waiting 1");
  });

  it("goes on without a database that fails, and says so once in the log", async () => {
    const { app, log } = make(
      "all",
      fakeDb(() => {
        throw new Error("Failed query: select …", { cause: new Error("no permission") });
      }),
    );
    const text = await scrape(app);
    await scrape(app);
    expect(text).toContain('karta_metrics_source_up{source="jobs"} 0');
    expect(text).not.toContain("karta_jobs{");
    expect(text).toContain("process_resident_memory_bytes");
    expect(log.mock.calls.flat()).toEqual([
      "Metrics: could not read jobs: no permission",
      "Metrics: could not read schedules: no permission",
      "Metrics: could not read background: no permission",
      "Metrics: could not read webhooks: no permission",
      "Metrics: could not read storage: no permission",
    ]);
  });

  it("reports only queued admissions as waits and distinguishes each queue rejection", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    try {
      const observer = createPublicQueueMetrics();
      const queue = new FairQueue({
        slots: 1,
        waiting: 2,
        waitingEach: 1,
        maxWaitMs: 500,
        observer,
      });
      const publicDb = fakeDb(() => []);
      Object.defineProperty(publicDb.$client, "waitingCount", { get: () => queue.waiting });
      const { app } = make(
        "tiles",
        fakeDb(() => []),
        { publicDb, publicQueueMetrics: observer },
      );

      const leave = await queue.enter("active");
      const next = queue.enter("client-a");
      await expect(queue.enter("client-a")).rejects.toBeInstanceOf(TooBusyError);
      const exiting = new AbortController();
      const cancelled = queue.enter("client-b", exiting.signal);
      await expect(queue.enter("client-c")).rejects.toBeInstanceOf(TooBusyError);
      expect(await scrape(app)).toContain("karta_public_db_queue_waiting 2");
      expect(await scrape(app)).toContain("karta_public_db_queue_wait_seconds_count 0");

      const cancelledCheck = expect(cancelled).rejects.toBeInstanceOf(ClientGoneError);
      exiting.abort();
      await cancelledCheck;
      const expired = expect(queue.enter("client-c")).rejects.toBeInstanceOf(TooBusyError);
      vi.advanceTimersByTime(125);
      leave();
      const leaveNext = await next;
      vi.advanceTimersByTime(375);
      await expired;
      leaveNext();

      const text = await scrape(app);
      expect(text).toContain("karta_public_db_queue_waiting 0");
      expect(text).toContain('karta_public_db_queue_wait_seconds_bucket{le="0.1"} 0');
      expect(text).toContain('karta_public_db_queue_wait_seconds_bucket{le="0.25"} 1');
      expect(text).toContain('karta_public_db_queue_wait_seconds_bucket{le="+Inf"} 1');
      expect(text).toContain("karta_public_db_queue_wait_seconds_sum 0.125");
      expect(text).toContain("karta_public_db_queue_wait_seconds_count 1");
      for (const reason of ["full", "client_limit", "timeout", "cancelled"]) {
        expect(text).toContain(`karta_public_db_queue_rejected_total{reason="${reason}"} 1`);
      }
      expect(text).not.toContain("client-a");
    } finally {
      vi.useRealTimers();
    }
  });

  it("has only what the role knows", async () => {
    const tiles = await scrape(make("tiles").app);
    expect(tiles).toContain("karta_catalog_age_seconds");
    expect(tiles).toContain('role="tiles"');
    expect(tiles).not.toContain("karta_jobs");
    expect(tiles).not.toContain("karta_metrics_source_up");
    const api = await scrape(make("api").app);
    expect(api).toContain("karta_metrics_source_up");
    expect(api).not.toContain("karta_catalog");
    expect(api).not.toContain("karta_public_db_queue");
  });
});

describe("tiles", () => {
  it("are counted by how they were made and what the cache had", async () => {
    const { app, metrics } = make();
    metrics.countTile("cached", "hit");
    metrics.countTile("cached", "hit");
    metrics.countTile("cached");
    metrics.countTile("remote");
    const text = await scrape(app);
    expect(text).toContain('karta_tiles_total{source="cached",cache="hit"} 2');
    expect(text).toContain('karta_tiles_total{source="cached",cache="none"} 1');
    expect(text).toContain('karta_tiles_total{source="remote",cache="none"} 1');
    expect(text).toContain('karta_tiles_total{source="live",cache="none"} 0');
  });
});

it("counts a 503 for a client that has gone as 499, not as a fault (D-250)", async () => {
  const requests = createRequestMetrics();
  const app = new Hono();
  app.use("*", requests.middleware);
  app.get("/busy", (c) => c.json({}, 503));
  await app.request("/busy");
  await app.request("/busy", { signal: AbortSignal.abort() });
  const text = metricsText(requests.families());
  expect(text).toContain('karta_http_requests_total{route="/busy",method="GET",status="503"} 1');
  expect(text).toContain('karta_http_requests_total{route="/busy",method="GET",status="499"} 1');
});

describe("the duration histogram", () => {
  it("adds its buckets up, a bound being within its bucket", () => {
    const requests = createRequestMetrics();
    for (const seconds of [0.001, 0.005, 0.3, 60]) requests.observe("/x", "GET", 200, seconds);
    const text = metricsText(requests.families());
    const at = (le: string) =>
      Number(new RegExp(`_bucket\\{route="/x",method="GET",le="${le}"\\} (\\d+)`).exec(text)?.[1]);
    expect([at("0.005"), at("0.25"), at("0.5"), at("10"), at("\\+Inf")]).toEqual([2, 2, 3, 3, 4]);
    expect(text).toContain('_sum{route="/x",method="GET"} 60.306');
    expect(text).toContain('_count{route="/x",method="GET"} 4');
  });
});

describe("routePattern", () => {
  it("prefers the whole pattern, then the longest prefix", () => {
    const of = (...paths: string[]) => routePattern(paths.map((path) => ({ path })));
    expect(of("/*", "/ogc/*", "/ogc/collections/:id", "/ogc/*", "/*")).toBe("/ogc/collections/:id");
    expect(of("/*", "/api/*", "/api/auth/*", "/*")).toBe("/api/auth/*");
    expect(of("/*", "/m/*")).toBe("/m/*");
    expect(of()).toBe("/*");
  });
});

describe("createSourceReader", () => {
  it("doesn't wait for a source that hangs, nor ask it twice at once", async () => {
    let asked = 0;
    let answer: (() => void) | undefined;
    const read = createSourceReader(
      [
        {
          name: "slow",
          read: () => {
            asked++;
            return new Promise((resolve) => {
              answer = () => resolve([]);
            });
          },
        },
      ],
      { log: () => {}, timeoutMs: 10 },
    );
    const up = async () => (await read()).at(-1)?.samples[0]?.value;
    expect(await up()).toBe(0);
    expect(await up()).toBe(0);
    expect(asked).toBe(1);
    answer?.();
    await new Promise((r) => setTimeout(r, 0));
    const again = up();
    answer?.();
    expect(await again).toBe(1);
    expect(asked).toBe(2);
  });
});

describe("metricsText", () => {
  it("escapes label values", () => {
    const text = metricsText([
      { name: "x", help: "a\nb", type: "gauge", samples: [{ labels: { l: 'a"\\\n' }, value: 1 }] },
    ]);
    expect(text).toBe('# HELP x a\\nb\n# TYPE x gauge\nx{l="a\\"\\\\\\n"} 1\n');
  });
});
