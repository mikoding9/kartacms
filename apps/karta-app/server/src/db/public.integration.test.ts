import { serve } from "@hono/node-server";
import { sql } from "drizzle-orm";
import { Hono } from "hono";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { rememberAsker } from "../net/asker.js";
import { overloaded } from "../net/overload.js";
import { adminUrl, createTestDatabase, type TestDatabase } from "../testing/pg.js";
import type { Db } from "./client.js";
import { createPublicDb, publicShare } from "./public.js";

it("leaves connections for everything else at every size of the pool", () => {
  for (let max = 2; max <= 500; max++) {
    expect(publicShare(max), String(max)).toBeGreaterThanOrEqual(1);
    expect(max - publicShare(max), String(max)).toBeGreaterThanOrEqual(1);
  }
  expect([2, 3, 4, 5, 10, 20].map(publicShare)).toEqual([1, 2, 2, 3, 7, 14]);
});

describe.skipIf(!adminUrl)("the connections for public queries (integration, D-223)", () => {
  let testDb: TestDatabase;
  const open: Db[] = [];

  beforeAll(async () => {
    testDb = await createTestDatabase({ postgis: false });
  });
  afterAll(async () => {
    for (const db of open) await db.$client.end();
    await testDb?.drop();
  });

  function make(max: number, timeoutMs = 5000, statementTimeout = "30s"): Db {
    const db = createPublicDb(testDb.urlFor("karta_app"), { max, timeoutMs, statementTimeout });
    open.push(db);
    return db;
  }
  const slow = (seconds: number) => sql`select pg_sleep(${seconds}::float8)`;
  const busy = async () => {
    const { rows } = await testDb.query(
      "superuser",
      `select count(*)::int as n from pg_stat_activity
       where datname = current_database() and usename = 'karta_app' and state <> 'idle'
         and query like '%pg_sleep%'`,
    );
    return rows[0].n;
  };

  it("ends a query after its own limit, or the general one where that is shorter", async () => {
    const shown = async (db: Db) =>
      (await db.execute<{ statement_timeout: string }>(sql`show statement_timeout`)).rows[0]
        ?.statement_timeout;
    expect(await shown(make(1, 15_000))).toBe("15s");
    expect(await shown(make(1, 15_000, "2s"))).toBe("2s");
    expect(await shown(make(1, 15_000, "0"))).toBe("15s");
  });

  it("queues queries, selects and transactions alike, and gives every turn back", async () => {
    const db = make(1);
    const failing = db.execute(sql`select 1/0`).catch(() => "failed");
    const rolledBack = db
      .transaction(async (tx) => {
        await tx.execute(sql`select 1`);
        throw new Error("no");
      })
      .catch(() => "rolled back");
    const rest = Array.from({ length: 5 }, (_, i) => db.execute(sql`select ${i}::int as i`));
    expect(await failing).toBe("failed");
    expect(await rolledBack).toBe("rolled back");
    expect((await Promise.all(rest)).map((r) => r.rows[0]?.i)).toEqual([0, 1, 2, 3, 4]);
    expect(db.$client.waitingCount).toBe(0);
  });

  /** A server whose `/slow` holds a connection, and whose visitors say who they are. */
  async function server(db: Db) {
    const app = new Hono();
    app.use(
      "*",
      rememberAsker((c) => c.req.header("x-from") ?? "nobody"),
    );
    app.get("/slow", async (c) => {
      await db.execute(slow(0.6));
      return c.text("done");
    });
    app.onError((e, c) => {
      const why = overloaded(c, e);
      return why ? c.json(why, 503) : c.text(String(e), 500);
    });
    return new Promise<{ url: string; close: () => void }>((resolve) => {
      const s = serve({ fetch: app.fetch, port: 0, hostname: "127.0.0.1" }, ({ port }) =>
        resolve({ url: `http://127.0.0.1:${port}`, close: () => s.close() }),
      );
    });
  }

  it("answers 503 with Retry-After when the wait is too long", async () => {
    const { url, close } = await server(make(1, 300, "30s"));
    try {
      // The first is ended after its 0.3 s; the last waited as long and never began.
      const all = await Promise.all([1, 2, 3].map(() => fetch(`${url}/slow`)));
      const codes = await Promise.all(
        all.map(async (r) => ((await r.json()) as Error & { code: string }).code),
      );
      expect(all.map((r) => r.status)).toEqual([503, 503, 503]);
      expect(codes).toContain("server_busy");
      expect(codes).toContain("query_timed_out");
      expect(all[0]?.headers.get("retry-after")).toBe("5");
      expect(all[0]?.headers.get("cache-control")).toBe("no-store");
    } finally {
      close();
    }
  });

  it("never begins what a client asked for that has gone", async () => {
    const db = make(2);
    const { url, close } = await server(db);
    try {
      const client = new AbortController();
      const headers = { "x-from": "impatient" };
      const asked = Array.from({ length: 20 }, () =>
        fetch(`${url}/slow`, { signal: client.signal, headers }).catch(() => "gone"),
      );
      await expect.poll(() => db.$client.waitingCount).toBe(19);
      // One address holds one of the two: another begins at once.
      const other = fetch(`${url}/slow`, { headers: { "x-from": "patient" } });
      await expect.poll(busy).toBe(2);
      client.abort();
      await Promise.all(asked);
      await expect.poll(() => db.$client.waitingCount).toBe(0);
      expect(await (await other).text()).toBe("done");
      await expect.poll(busy).toBe(0);
    } finally {
      close();
    }
  });
});
