import { gunzipSync } from "node:zlib";
import { Hono } from "hono";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { CurrentUser } from "../auth/guard.js";
import { type CachedLayer, loadCatalog } from "../catalog/cache.js";
import { createDb, type Db } from "../db/client.js";
import { setupDatabase } from "../db/setup.js";
import { createJobService, type JobService } from "../jobs/service.js";
import { TooBusyError } from "../net/fair-queue.js";
import { createLayerRegistry, type LayerRegistry } from "../registry/layers.js";
import { apiRoutes } from "../routes/api.js";
import { ogcRoutes } from "../routes/ogc.js";
import { unusedService } from "../testing/catalog.js";
import { type FakeQueue, fakeQueue } from "../testing/fakes.js";
import { expectDocumented } from "../testing/openapi.js";
import { adminUrl, createTestDatabase, type TestDatabase } from "../testing/pg.js";
import { createTileService } from "./cached.js";
import { tileEtag } from "./etag.js";
import { createLiveTileEngine } from "./live.js";
import { createTileTokenService } from "./token.js";
import type { TileService } from "./types.js";

const APP = "http://localhost:5173";
const OGC = `${APP}/ogc`;

/** The user's own data, created by the database owner. */
const USER_TABLES = `
  create schema city;
  create table city.points (id integer primary key, name text, geom geometry(Point, 4326) not null);
  insert into city.points values (1, 'Berlin', ST_SetSRID(ST_MakePoint(13.4, 52.5), 4326)),
    (2, 'Far away', ST_SetSRID(ST_MakePoint(-170, -60), 4326));
  create table city.other (id integer primary key, geom geometry(Point, 4326) not null);
  insert into city.other values (1, ST_SetSRID(ST_MakePoint(13.4, 52.5), 4326));
  create table city.imagery (id integer primary key, geom geometry(Point, 4326) not null);
  create table city.races (id integer primary key, name text, geom geometry(Point, 4326) not null);
  insert into city.races values (1, 'before', ST_SetSRID(ST_MakePoint(13.4, 52.5), 4326));
  create table city.races_new (like city.races including all);
  insert into city.races_new values (1, 'after', ST_SetSRID(ST_MakePoint(13.4, 52.5), 4326));
  create table city.secret (id integer primary key, geom geometry(Point, 4326) not null);
  grant usage on schema city to karta_app;
  grant select on all tables in schema city to karta_app;
`;

/** The z5 tile with Berlin in it, and one with nothing in it, between the points (z, x, y). */
const BERLIN: [number, number, number] = [5, 17, 10];
const NOWHERE: [number, number, number] = [5, 3, 20];

// biome-ignore lint/suspicious/noExplicitAny: response bodies are checked field by field.
const json = async (res: Response): Promise<any> => res.json();

describe.skipIf(!adminUrl)("tile cache (integration)", () => {
  let testDb: TestDatabase;
  let db: Db;
  let queue: FakeQueue;
  let jobs: JobService;
  let registry: LayerRegistry;
  let service: TileService;
  let logs: string[];
  let adminId: string;
  const ids: Record<string, string> = {};

  beforeAll(async () => {
    testDb = await createTestDatabase();
    await setupDatabase({
      migrationDatabaseUrl: testDb.urlFor("karta_owner"),
      dataSchema: "karta_data",
    });
    await testDb.query("superuser", USER_TABLES);
    const admin = await testDb.query(
      "superuser",
      `insert into karta.users (name, email, role)
       values ('Ada', 'ada@example.test', 'admin')
       returning id`,
    );
    adminId = admin.rows[0].id;
    db = createDb(testDb.urlFor("karta_app"), "5s");
    queue = fakeQueue();
    jobs = createJobService(db, queue);
    registry = createLayerRegistry(db, { dataSchema: "karta_data", jobs });
    for (const table of ["points", "other", "imagery", "secret", "races"]) {
      const layer = await registry.registerTable({ schema: "city", table });
      ids[table] = layer.id;
      await registry.update(layer.id, { visibility: "public" }, null);
    }
    await testDb.query("superuser", "update karta.layers set kind = 'raster' where id = $1", [
      ids.imagery,
    ]);
  });

  afterAll(async () => {
    await db?.$client.end();
    await testDb?.drop();
  });

  beforeEach(() => {
    logs = [];
    service = createTileService(db, createLiveTileEngine(db), { log: (m) => logs.push(m) });
  });

  const id = (table: string): string => {
    const value = ids[table];
    if (!value) throw new Error(`no layer for ${table}`);
    return value;
  };

  async function cached(table: string): Promise<CachedLayer> {
    const layer = (await loadCatalog(db)).layersById.get(id(table));
    if (!layer) throw new Error(`no layer for ${table}`);
    return layer;
  }

  async function rows(table: string) {
    const { rows } = await testDb.query(
      "superuser",
      `select revision::integer, z, x, y, octet_length(gzipped) as size, etag, created_at
       from karta.tile_cache where layer_id = $1 order by revision, z, x, y`,
      [id(table)],
    );
    return rows;
  }

  async function revision(table: string): Promise<number> {
    const { rows } = await testDb.query(
      "superuser",
      "select revision::integer from karta.layers where id = $1",
      [id(table)],
    );
    return rows[0].revision;
  }

  async function clearCache() {
    await testDb.query("superuser", "delete from karta.tile_cache");
  }

  describe("the tile service", () => {
    it("misses, hits, goes stale after the maximum age, and misses at a new revision after a refresh", async () => {
      await registry.update(id("points"), { mode: "cached" }, null);
      const layer = await cached("points");
      const rev = await revision("points");

      const miss = await service.tile(layer, ...BERLIN);
      expect(miss).toMatchObject({ cache: "miss", notModified: false });
      expect(miss?.bytes.byteLength).toBeGreaterThan(0);
      expect(miss?.etag).toBe(tileEtag(miss?.bytes ?? new Uint8Array()));
      const stored = await rows("points");
      expect(stored).toHaveLength(1);
      expect(stored[0]).toMatchObject({ revision: rev, z: 5, x: 17, y: 10, etag: miss?.etag });

      const hit = await service.tile(layer, ...BERLIN);
      expect(hit).toMatchObject({ cache: "hit", notModified: false, etag: miss?.etag });
      expect(hit?.bytes).toEqual(miss?.bytes);

      // Older than the maximum age (1 hour by default): rebuilt and stored again.
      await testDb.query(
        "superuser",
        "update karta.tile_cache set created_at = now() - interval '2 hours' where layer_id = $1",
        [id("points")],
      );
      const stale = await service.tile(layer, ...BERLIN);
      expect(stale).toMatchObject({ cache: "stale", etag: miss?.etag });
      const restored = await rows("points");
      expect(restored).toHaveLength(1);
      expect(Date.now() - new Date(restored[0].created_at).getTime()).toBeLessThan(60_000);

      // A new maximum age applies at once: each lookup reads it.
      await registry.update(id("points"), { cacheMaxAgeSeconds: 60 }, null);
      await testDb.query(
        "superuser",
        "update karta.tile_cache set created_at = now() - interval '2 minutes' where layer_id = $1",
        [id("points")],
      );
      expect((await service.tile(layer, ...BERLIN))?.cache).toBe("stale");
      expect((await service.tile(layer, ...BERLIN))?.cache).toBe("hit");

      // The refresh bumps the revision in the database; the catalog's copy does not matter.
      await registry.refresh(id("points"), null);
      const afterRefresh = await service.tile(layer, ...BERLIN);
      expect(afterRefresh?.cache).toBe("miss");
      expect((await rows("points")).map((r) => r.revision)).toEqual([rev, rev + 1]);
      expect((await service.tile(layer, ...BERLIN))?.cache).toBe("hit");
    });

    it("keeps no empty tile outside the layer's extent, and every other (D-223)", async () => {
      await clearCache();
      const layer = await cached("points");
      const place = async (extent: number[] | null, at: [number, number, number]) => {
        await clearCache();
        const tile = await service.tile({ ...layer, extent } as CachedLayer, ...at);
        expect(tile?.cache).toBe("miss");
        return [tile?.bytes.byteLength ? "drawn" : "empty", (await rows("points")).length];
      };
      const berlin = [13.4, 52.5, 13.4, 52.5];
      expect(await place(berlin, NOWHERE)).toEqual(["empty", 0]);
      expect(await place(berlin, BERLIN)).toEqual(["drawn", 1]);
      // Inside the extent, but nothing there.
      expect(await place([-180, -80, 180, 80], NOWHERE)).toEqual(["empty", 1]);
      expect(await place(null, NOWHERE)).toEqual(["empty", 1]);
      // Rows were added outside since the extent was worked out: kept as any other.
      expect(await place([100, 0, 101, 1], BERLIN)).toEqual(["drawn", 1]);
      await clearCache();
    });

    it("answers a matching If-None-Match from the cache without the bytes", async () => {
      await clearCache();
      const layer = await cached("points");
      const first = await service.tile(layer, ...BERLIN);
      const etag = first?.etag ?? "";
      for (const inm of [etag, `W/${etag}`, `"other", ${etag}`, "*"]) {
        const res = await service.tile(layer, ...BERLIN, inm);
        expect(res).toMatchObject({ cache: "hit", notModified: true, etag });
        expect(res?.bytes.byteLength).toBe(0);
      }
      const other = await service.tile(layer, ...BERLIN, '"other"');
      expect(other).toMatchObject({ cache: "hit", notModified: false });
      expect(other?.bytes).toEqual(first?.bytes);
      // A miss that renders the same bytes still answers 304.
      await clearCache();
      expect(await service.tile(layer, ...BERLIN, etag)).toMatchObject({
        cache: "miss",
        notModified: true,
      });
    });

    it("keeps a tile gzipped once, and sends it so or unpacked (D-249)", async () => {
      await clearCache();
      const layer = await cached("points");
      const plain = await createLiveTileEngine(db).render(layer, ...BERLIN);
      const etag = tileEtag(plain);
      for (const cache of ["miss", "hit"]) {
        await clearCache();
        if (cache === "hit") await service.tile(layer, ...BERLIN);
        const packed = await service.tile(layer, ...BERLIN, undefined, "gzip, br");
        expect(packed).toMatchObject({ cache, contentEncoding: "gzip", etag: `W/${etag}` });
        expect(new Uint8Array(gunzipSync(packed?.bytes ?? new Uint8Array()))).toEqual(plain);
        expect((await rows("points"))[0]).toMatchObject({ size: packed?.bytes.byteLength, etag });

        for (const encoding of [undefined, "identity", "br, gzip;q=0"]) {
          const unpacked = await service.tile(layer, ...BERLIN, undefined, encoding);
          expect(unpacked).toMatchObject({ cache: "hit", etag });
          expect(unpacked?.contentEncoding).toBeUndefined();
          expect(new Uint8Array(unpacked?.bytes ?? [])).toEqual(plain);
        }
        // Either ETag is known again, whichever encoding is asked for now.
        for (const known of [etag, `W/${etag}`]) {
          for (const encoding of [undefined, "gzip"]) {
            const again = await service.tile(layer, ...BERLIN, known, encoding);
            expect(again).toMatchObject({ cache: "hit", notModified: true });
          }
        }
      }
      // An empty tile has nothing to pack.
      const empty = await service.tile(layer, ...NOWHERE, undefined, "gzip");
      expect(empty?.bytes.byteLength).toBe(0);
      expect(empty?.contentEncoding).toBeUndefined();
      await clearCache();
    });

    it("caches empty tiles as zero bytes", async () => {
      const layer = await cached("points");
      const miss = await service.tile(layer, ...NOWHERE);
      expect(miss).toMatchObject({ cache: "miss", etag: tileEtag(new Uint8Array(0)) });
      expect(miss?.bytes.byteLength).toBe(0);
      const stored = (await rows("points")).filter((r) => r.x === NOWHERE[1]);
      expect(stored).toMatchObject([{ size: 0, etag: tileEtag(new Uint8Array(0)) }]);
      expect((await service.tile(layer, ...NOWHERE))?.cache).toBe("hit");
    });

    it("renders live and stores nothing when the catalog says cached but the database says live", async () => {
      const layer = { ...(await cached("other")), mode: "cached" as const };
      const res = await service.tile(layer, ...BERLIN);
      expect(res?.cache).toBeUndefined();
      expect(res?.bytes.byteLength).toBeGreaterThan(0);
      expect(await rows("other")).toEqual([]);
    });

    describe("a tile drawn from old data is never kept under a newer revision (D-223)", () => {
      const text = (tile: { bytes: Uint8Array } | undefined) =>
        Buffer.from(tile?.bytes ?? []).toString("latin1");
      const sqlAs = (statement: string, params?: unknown[]) =>
        testDb.query("superuser", statement, params);

      beforeEach(async () => {
        await sqlAs("update city.races set name = 'before'");
        await sqlAs(
          `update karta.layers set source_table = 'races', attributes = $2, mode = 'cached',
             cache_max_age_seconds = 3600 where id = $1`,
          [
            id("races"),
            JSON.stringify([
              { name: "id", type: "integer" },
              { name: "name", type: "text" },
            ]),
          ],
        );
        await clearCache();
      });

      /** Asks with the catalog of before the change, then with that of after it. */
      async function across(change: () => Promise<unknown>) {
        const before = await cached("races");
        await change();
        const late = await service.tile(before, ...BERLIN);
        return { late, next: await service.tile(await cached("races"), ...BERLIN) };
      }

      it("when the data was replaced", async () => {
        const { late, next } = await across(() =>
          sqlAs(
            "update karta.layers set source_table = 'races_new', revision = revision + 1 where id = $1",
            [id("races")],
          ),
        );
        // Whoever asked first gets what was drawn; nobody else does.
        expect(text(late)).toContain("before");
        expect(late?.etag).toBe(tileEtag(late?.bytes ?? new Uint8Array()));
        expect(next?.cache).toBe("miss");
        expect(text(next)).toContain("after");
        expect((await service.tile(await cached("races"), ...BERLIN))?.cache).toBe("hit");
      });

      it("when the attributes changed", async () => {
        const { late, next } = await across(() =>
          sqlAs(
            `update karta.layers set attributes = '[{"name": "id", "type": "integer"}]',
               revision = revision + 1 where id = $1`,
            [id("races")],
          ),
        );
        expect(text(late)).toContain("before");
        expect(next?.cache).toBe("miss");
        expect(text(next)).not.toContain("before");
      });

      it("while a refresh is still unknown to the catalog, the new rows are kept", async () => {
        const { late, next } = await across(async () => {
          await sqlAs("update city.races set name = 'edited'");
          await registry.refresh(id("races"), null);
        });
        expect(text(late)).toContain("edited");
        expect(next).toMatchObject({ cache: "hit", etag: late?.etag });
      });

      it("when a refresh or a replacement lands while the tile is being drawn", async () => {
        const start = await revision("races");
        const layer = await cached("races");
        for (const [i, change] of [
          async () => {
            await sqlAs("update city.races set name = 'edited'");
            await registry.refresh(id("races"), null);
          },
          () =>
            sqlAs(
              "update karta.layers set source_table = 'races_new', revision = revision + 1 where id = $1",
              [id("races")],
            ),
        ].entries()) {
          await clearCache();
          // The statement has begun, and waits at the row it is about to store.
          const blocker = new pg.Client({ connectionString: testDb.urlFor("superuser") });
          await blocker.connect();
          try {
            await blocker.query("begin");
            await blocker.query(
              `insert into karta.tile_cache (layer_id, revision, z, x, y, gzipped, etag)
               values ($1, $2, $3, $4, $5, '', 'x')`,
              [id("races"), start + i, ...BERLIN],
            );
            const drawing = service.tile(layer, ...BERLIN);
            await expect
              .poll(async () => {
                const { rows } = await sqlAs(
                  `select count(*)::int as n from pg_stat_activity
                   where datname = current_database() and wait_event_type = 'Lock'`,
                );
                return rows[0].n;
              })
              .toBe(1);
            await change();
            await blocker.query("rollback");
            expect((await drawing)?.cache).toBe("miss");
          } finally {
            await blocker.end();
          }
          expect((await rows("races")).map((r) => r.revision)).toEqual([start + i]);
          const next = await service.tile(await cached("races"), ...BERLIN);
          expect(next?.cache).toBe("miss");
          expect(text(next)).toContain(i === 0 ? "edited" : "after");
        }
      });
    });

    it("serves a tile whose connection is lost while it is stored", async () => {
      await registry.update(id("points"), { mode: "cached" }, null);
      const layer = await cached("points");
      await clearCache();
      const blocker = new pg.Client({ connectionString: testDb.urlFor("superuser") });
      await blocker.connect();
      try {
        await blocker.query("begin");
        await blocker.query(
          `insert into karta.tile_cache (layer_id, revision, z, x, y, gzipped, etag)
           values ($1, $2, $3, $4, $5, '', 'x')`,
          [id("points"), await revision("points"), ...BERLIN],
        );
        const drawing = service.tile(layer, ...BERLIN);
        await expect
          .poll(async () => {
            const { rows } = await testDb.query(
              "superuser",
              `select count(pg_terminate_backend(pid))::int as n from pg_stat_activity
               where datname = current_database() and wait_event_type = 'Lock'`,
            );
            return rows[0].n;
          })
          .toBe(1);
        expect((await drawing)?.cache).toBe("miss");
      } finally {
        await blocker.end();
      }
      expect((await service.tile(layer, ...BERLIN))?.cache).toBe("miss");
    });

    it("outlives a connection that is lost between two queries of a request", async () => {
      const client = await db.$client.connect();
      const lost = new Promise((resolve) => client.once("end", resolve));
      const { rows } = await client.query("select pg_backend_pid() as pid");
      // Without a listener on the connection, this would end the process.
      await testDb.query("superuser", "select pg_terminate_backend($1)", [rows[0].pid]);
      await lost;
      await expect(client.query("select 1")).rejects.toThrow();
      client.release(true);
      expect((await db.execute<{ n: number }>("select 1 as n")).rows[0]?.n).toBe(1);
    });

    it("answers undefined for a layer deleted since the catalog loaded", async () => {
      const layer = {
        ...(await cached("points")),
        id: "00000000-0000-4000-8000-000000000000",
        mode: "cached" as const,
      };
      expect(await service.tile(layer, ...BERLIN)).toBeUndefined();
    });

    it("serves the rendered tile when storing fails, logging once", async () => {
      await clearCache();
      const layer = await cached("points");
      await testDb.query("superuser", "revoke insert, update on karta.tile_cache from karta_app");
      try {
        const first = await service.tile(layer, ...BERLIN);
        expect(first?.cache).toBe("miss");
        expect(first?.bytes.byteLength).toBeGreaterThan(0);
        expect(first?.etag).toBe(tileEtag(first?.bytes ?? new Uint8Array()));
        expect((await service.tile(layer, ...BERLIN))?.cache).toBe("miss");
        expect(logs).toHaveLength(1);
        expect(logs[0]).toContain("Could not store a tile");
        expect(await rows("points")).toEqual([]);
      } finally {
        await testDb.query("superuser", "grant insert, update on karta.tile_cache to karta_app");
      }
    });

    it("doesn't draw a tile instead of looking it up when no turn came (D-223)", async () => {
      const layer = await cached("points");
      let asked = 0;
      const refusing = {
        execute: async () => {
          asked += 1;
          throw new Error("Failed query", { cause: new TooBusyError() });
        },
      } as unknown as Db;
      const busy = createTileService(refusing, createLiveTileEngine(refusing), {
        log: (m) => logs.push(m),
      });
      await expect(busy.tile(layer, ...BERLIN)).rejects.toThrow("Failed query");
      expect(asked).toBe(1);
      expect(logs).toEqual([]);
    });

    it("does not hide render errors", async () => {
      await registry.update(id("secret"), { mode: "cached" }, null);
      const layer = await cached("secret");
      await testDb.query("superuser", "revoke select on city.secret from karta_app");
      try {
        await expect(service.tile(layer, ...BERLIN)).rejects.toThrow();
      } finally {
        await testDb.query("superuser", "grant select on city.secret to karta_app");
        await registry.update(id("secret"), { mode: "live" }, null);
      }
    });

    it("throws a render error at once, without rendering a second time", async () => {
      await clearCache();
      const base = await cached("points");
      // A column the table does not have: the render fails with 42703, not a store failure.
      const layer = {
        ...base,
        attributes: [...base.attributes, { name: "no_such_column", type: "text" }],
      };
      const engine = createLiveTileEngine(db);
      let renders = 0;
      const counting = createTileService(
        db,
        {
          render: (...args) => {
            renders += 1;
            return engine.render(...args);
          },
        },
        { log: (m) => logs.push(m) },
      );
      await expect(counting.tile(layer, ...BERLIN)).rejects.toThrow();
      expect(renders).toBe(0);
      expect(logs).toEqual([]);
    });
  });

  describe("the /ogc tile route", () => {
    function ogc() {
      const app = new Hono();
      app.route(
        "/ogc",
        ogcRoutes({
          catalog: {
            layerBySlug: async (slug) => (await loadCatalog(db)).layersBySlug.get(slug),
            current: () => loadCatalog(db),
          },
          tiles: service,
          tokens: createTileTokenService({ secret: "t".repeat(40), ttlSeconds: 300 }),
          baseUrl: OGC,
          pubBaseUrl: `${APP}/pub`,
          bundledFonts: [],
        }),
      );
      return app;
    }
    const path = async (table: string, [z, x, y]: [number, number, number]) =>
      `/ogc/collections/${(await cached(table)).slug}/tiles/WebMercatorQuad/${z}/${y}/${x}`;

    it("says X-Karta-Cache on 200, 304 and 204, keeps no-cache, and nothing for live layers", async () => {
      await clearCache();
      await registry.update(id("points"), { mode: "cached" }, null);
      const app = ogc();
      const url = await path("points", BERLIN);
      const miss = await app.request(url);
      expect(miss.status).toBe(200);
      expect(miss.headers.get("x-karta-cache")).toBe("miss");
      expect(miss.headers.get("cache-control")).toBe("public, no-cache");
      const etag = miss.headers.get("etag") ?? "";
      const bytes = new Uint8Array(await miss.arrayBuffer());
      expect(etag).toBe(tileEtag(bytes));

      const hit = await app.request(url);
      expect(hit.headers.get("x-karta-cache")).toBe("hit");
      expect(new Uint8Array(await hit.arrayBuffer())).toEqual(bytes);

      const notModified = await app.request(url, { headers: { "If-None-Match": etag } });
      expect(notModified.status).toBe(304);
      expect(notModified.headers.get("etag")).toBe(etag);
      expect(notModified.headers.get("x-karta-cache")).toBe("hit");
      expect(await notModified.text()).toBe("");

      const empty = await app.request(await path("points", NOWHERE));
      expect(empty.status).toBe(204);
      expect(empty.headers.get("x-karta-cache")).toBe("miss");
      expect((await app.request(await path("points", NOWHERE))).headers.get("x-karta-cache")).toBe(
        "hit",
      );

      const packed = await app.request(url, { headers: { "Accept-Encoding": "gzip" } });
      expect(packed.headers.get("content-encoding")).toBe("gzip");
      expect(packed.headers.get("etag")).toBe(`W/${etag}`);
      expect(packed.headers.get("vary")).toBe("Accept-Encoding");
      expect(new Uint8Array(gunzipSync(await packed.arrayBuffer()))).toEqual(bytes);

      const live = await app.request(await path("other", BERLIN));
      expect(live.status).toBe(200);
      expect(live.headers.get("x-karta-cache")).toBeNull();
    });
  });

  describe("the layer API", () => {
    function api() {
      const admin: CurrentUser = {
        id: adminId,
        email: "ada@example.test",
        name: "Ada",
        role: "admin",
        isAdmin: true,
        teams: [],
      };
      const app = new Hono();
      app.route(
        "/api",
        apiRoutes({
          authHandler: async () => new Response(null),
          resolveUser: async (h) =>
            h.get("x-test-user") === "editor"
              ? { ...admin, role: "editor", isAdmin: false }
              : admin,
          publicAppUrl: APP,
          registry,
          uploads: unusedService(),
          jobs,
          tokens: createTileTokenService({ secret: "t".repeat(40), ttlSeconds: 300 }),
          styles: unusedService(),
          spriteSets: unusedService(),
          fonts: unusedService(),
          maps: unusedService(),
          basemaps: unusedService(),
          apiKeys: unusedService(),
          users: unusedService(),
          teams: unusedService(),
        }),
      );
      return (method: string, url: string, body?: unknown, who = "admin") =>
        app.request(`/api${url}`, {
          method,
          headers: { "x-test-user": who, "content-type": "application/json" },
          ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        });
    }

    /** Purge jobs of a layer, oldest first, as the database has them. */
    async function purges(table: string) {
      const { rows } = await testDb.query(
        "superuser",
        `select id, status, payload, created_by from karta.jobs
         where type = 'tile_cache_purge' and layer_id = $1 order by created_at, id`,
        [id(table)],
      );
      return rows;
    }

    /** Marks the layer's queued purges as done, as the worker would. */
    async function runPurges(table: string) {
      await testDb.query(
        "superuser",
        `update karta.jobs set status = 'succeeded', finished_at = now()
         where type = 'tile_cache_purge' and layer_id = $1 and status = 'queued'`,
        [id(table)],
      );
    }

    it("refuses published, uncacheable layers and bad maximum ages with their codes", async () => {
      const req = api();
      const patch = async (table: string, body: unknown) => {
        const res = await req("PATCH", `/layers/${id(table)}`, body);
        const payload = await json(res);
        if (res.status >= 400) expect(typeof payload.message).toBe("string");
        return `${res.status} ${payload.error ?? ""}`.trim();
      };
      expect(await patch("other", { mode: "published" })).toBe("400 use_publish");
      expect(await patch("imagery", { mode: "cached" })).toBe("409 mode_not_supported");
      expect(await patch("other", { mode: "bogus" })).toBe("400 invalid_body");
      for (const bad of [59, 2_592_001, 90.5, 0, -60]) {
        expect(await patch("other", { cacheMaxAgeSeconds: bad })).toBe("400 invalid_cache_max_age");
      }
      expect(await patch("other", { cacheMaxAgeSeconds: "60" })).toBe("400 invalid_body");
      const editor = await req("PATCH", `/layers/${id("other")}`, { mode: "cached" }, "editor");
      expect(editor.status).toBe(404); // They read none of it.
    });

    it("sets the mode and the maximum age without bumping the revision, and purges on leaving cached", async () => {
      const req = api();
      const rev = await revision("other");
      queue.enqueued.length = 0;

      // A maximum age set while live is kept for later.
      let res = await req("PATCH", `/layers/${id("other")}`, { cacheMaxAgeSeconds: 600 });
      expect(res.status).toBe(200);
      expect((await json(res)).layer).toMatchObject({ mode: "live", cacheMaxAgeSeconds: 600 });

      res = await req("PATCH", `/layers/${id("other")}`, { mode: "cached" });
      expect((await json(res)).layer).toMatchObject({ mode: "cached", cacheMaxAgeSeconds: 600 });
      res = await req("PATCH", `/layers/${id("other")}`, { cacheMaxAgeSeconds: 86_400 });
      expect((await json(res)).layer).toMatchObject({
        mode: "cached",
        cacheMaxAgeSeconds: 86_400,
      });
      expect(await revision("other")).toBe(rev);
      expect(await purges("other")).toEqual([]);

      res = await req("PATCH", `/layers/${id("other")}`, { mode: "live" });
      expect((await json(res)).layer).toMatchObject({ mode: "live", cacheMaxAgeSeconds: 86_400 });
      expect(await revision("other")).toBe(rev);
      const [purge] = await purges("other");
      expect(purge).toMatchObject({
        status: "queued",
        created_by: adminId,
        payload: { job_id: purge?.id, layer_id: id("other"), scope: "stale" },
      });
      expect(queue.enqueued).toEqual([
        { task: "tile_cache_purge", input: purge?.payload, runId: expect.any(String) },
      ]);
      await runPurges("other");
    });

    it("defaults the maximum age to an hour when switching to cached", async () => {
      await testDb.query(
        "superuser",
        "update karta.layers set cache_max_age_seconds = null where id = $1",
        [id("other")],
      );
      const res = await api()("PATCH", `/layers/${id("other")}`, { mode: "cached" });
      expect((await json(res)).layer).toMatchObject({ mode: "cached", cacheMaxAgeSeconds: 3600 });
    });

    it("purges a cached layer after a zoom change or a refresh, once while one is queued", async () => {
      const req = api();
      queue.enqueued.length = 0;
      const before = (await purges("other")).length;
      const rev = await revision("other");
      await req("PATCH", `/layers/${id("other")}`, { maxZoom: 18 });
      expect(await revision("other")).toBe(rev + 1);
      await req("POST", `/layers/${id("other")}/refresh`);
      await req("PATCH", `/layers/${id("other")}`, { minZoom: 1 });
      expect(await revision("other")).toBe(rev + 3);
      expect(await purges("other")).toHaveLength(before + 1);
      expect(queue.enqueued).toHaveLength(1);

      // Once that one has run, the next change records a new one.
      await runPurges("other");
      await req("POST", `/layers/${id("other")}/refresh`);
      expect(await purges("other")).toHaveLength(before + 2);
      await runPurges("other");

      // A title change alters no tiles: no purge.
      await req("PATCH", `/layers/${id("other")}`, { title: "Other" });
      expect(await purges("other")).toHaveLength(before + 2);
    });

    it("does not purge a live layer on refresh", async () => {
      const req = api();
      const before = (await purges("secret")).length;
      await req("POST", `/layers/${id("secret")}/refresh`);
      expect(await purges("secret")).toHaveLength(before);
    });

    it("empties the cache with a scope-all purge, returning the queued one when asked twice", async () => {
      const req = api();
      await registry.update(id("points"), { mode: "cached" }, null);
      await runPurges("points");
      const first = await req("DELETE", `/layers/${id("points")}/cache`);
      expect(first.status).toBe(202);
      const emptied = await json(first);
      expectDocumented("emptyLayerCache", 202, emptied);
      const { job } = emptied;
      expect(job).toMatchObject({
        type: "tile_cache_purge",
        status: "queued",
        layerId: id("points"),
      });
      expect(job.payload).toBeUndefined();
      const again = await json(await req("DELETE", `/layers/${id("points")}/cache`));
      expect(again.job.id).toBe(job.id);
      expect((await purges("points")).filter((p) => p.status === "queued")).toMatchObject([
        { payload: { layer_id: id("points"), scope: "all" } },
      ]);
      // A queued `all` also covers a later `stale`.
      await req("POST", `/layers/${id("points")}/refresh`);
      expect((await purges("points")).filter((p) => p.status === "queued")).toHaveLength(1);

      const editor = await req("DELETE", `/layers/${id("points")}/cache`, undefined, "editor");
      expect(editor.status).toBe(404); // They read none of it.
      const unknown = await req("DELETE", "/layers/00000000-0000-4000-8000-000000000000/cache");
      expect(unknown.status).toBe(404);
      expect(await json(unknown)).toMatchObject({ error: "layer_not_found" });
      // Allowed in any mode.
      expect((await req("DELETE", `/layers/${id("imagery")}/cache`)).status).toBe(202);
      await runPurges("points");
      await runPurges("imagery");
    });

    it("counts the cache on demand, for admins only", async () => {
      const req = api();
      await clearCache();
      await registry.update(id("points"), { mode: "cached", cacheMaxAgeSeconds: 3600 }, null);
      const layer = await cached("points");
      await service.tile(layer, ...BERLIN);
      await service.tile(layer, ...NOWHERE);
      await testDb.query(
        "superuser",
        `update karta.tile_cache set created_at = now() - interval '2 hours'
         where layer_id = $1 and y = $2`,
        [id("points"), NOWHERE[2]],
      );
      // A row of an old revision counts towards the total, not the current tiles.
      await testDb.query(
        "superuser",
        `insert into karta.tile_cache (layer_id, revision, z, x, y, gzipped, etag)
         values ($1, 0, 0, 0, 0, '\\x0102'::bytea, '"x"')`,
        [id("points")],
      );
      const res = await req("GET", `/layers/${id("points")}/cache`);
      expect(res.status).toBe(200);
      const stats = await json(res);
      expectDocumented("getLayerCache", 200, stats);
      const { cache } = stats;
      const sizes = (await rows("points")).reduce((n, r) => n + r.size, 0);
      expect(cache).toMatchObject({ tiles: 3, bytes: sizes, currentTiles: 1 });
      expect(new Date(cache.oldest).getTime()).toBeLessThan(new Date(cache.newest).getTime());
      expect(cache.lastPurge).toMatchObject({ type: "tile_cache_purge", layerId: id("points") });

      // Not cached: nothing is current, and leaving cached mode recorded the last purge.
      await registry.update(id("points"), { mode: "live" }, null);
      const live = await json(await req("GET", `/layers/${id("points")}/cache`));
      expect(live.cache).toMatchObject({ tiles: 3, currentTiles: 0 });
      expectDocumented("getLayerCache", 200, live);
      expect(live.cache.lastPurge).toMatchObject({ status: "queued" });

      const none = await json(await req("GET", `/layers/${id("secret")}/cache`));
      // The secret layer has no tiles; its last purge is the one from leaving cached mode.
      expect(none.cache).toMatchObject({
        tiles: 0,
        bytes: 0,
        currentTiles: 0,
        oldest: null,
        newest: null,
        lastPurge: { type: "tile_cache_purge", layerId: id("secret") },
      });
      const editor = await req("GET", `/layers/${id("points")}/cache`, undefined, "editor");
      expect(editor.status).toBe(404); // They read none of it.
      expect((await req("GET", "/layers/nope/cache")).status).toBe(404);
      await runPurges("points");
    });

    it("hides maintenance jobs from the jobs list unless asked, and refuses to retry an old sweep run", async () => {
      const req = api();
      await jobs.start({ type: "noop", payload: {} });
      const { rows: sweepRows } = await testDb.query(
        "superuser",
        `insert into karta.jobs (type, status, payload, finished_at)
         values ('tile_cache_purge', 'failed', '{"scope": "stale"}', now()) returning id`,
      );
      const sweep = sweepRows[0].id;
      const list = async (query: string) =>
        ((await json(await req("GET", `/jobs${query}`))).jobs as { type: string }[]).map(
          (j) => j.type,
        );
      const plain = await list("?limit=200");
      expect(plain).toContain("noop");
      expect(plain).not.toContain("tile_cache_purge");
      expect(await list("?limit=200&maintenance=false")).not.toContain("tile_cache_purge");
      expect(await list("?limit=200&maintenance=true")).toEqual(
        expect.arrayContaining(["noop", "tile_cache_purge"]),
      );
      const typed = await list("?type=tile_cache_purge&limit=200");
      expect(typed.length).toBeGreaterThan(0);
      expect(typed.every((t) => t === "tile_cache_purge")).toBe(true);
      expect((await req("GET", "/jobs?maintenance=yes")).status).toBe(400);

      const retry = await req("POST", `/jobs/${sweep}/retry`);
      expect(retry.status).toBe(409);
      expect(await json(retry)).toEqual({
        error: "job_not_retryable",
        message: "The next cleanup runs on schedule.",
      });

      // A layer's purge can be retried like any job.
      const emptied = await json(await req("DELETE", `/layers/${id("other")}/cache`));
      await jobs.cancel(emptied.job.id, "system");
      expect((await req("POST", `/jobs/${emptied.job.id}/retry`)).status).toBe(200);
      await runPurges("other");
    });
  });
});
