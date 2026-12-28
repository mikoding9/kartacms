import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { Hono } from "hono";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { CurrentUser } from "../auth/guard.js";
import { loadCatalog } from "../catalog/cache.js";
import { createDb, type Db } from "../db/client.js";
import { setupDatabase } from "../db/setup.js";
import { createJobService, type JobService } from "../jobs/service.js";
import { createLayerRegistry, type LayerRegistry } from "../registry/layers.js";
import { apiRoutes } from "../routes/api.js";
import { ogcRoutes } from "../routes/ogc.js";
import { pubRoutes } from "../routes/pub.js";
import { createStorage } from "../storage/storage.js";
import { noBundledGlyphs, unusedService } from "../testing/catalog.js";
import { type FakeQueue, fakeQueue } from "../testing/fakes.js";
import { expectDocumented } from "../testing/openapi.js";
import { adminUrl, createTestDatabase, type TestDatabase } from "../testing/pg.js";
import { rangedStore } from "../testing/pmtiles.js";
import { createTileService } from "./cached.js";
import { createLiveTileEngine } from "./live.js";
import { createPmtilesReader, publishedEtag, zxyToTileId } from "./pmtiles.js";
import { createTileTokenService } from "./token.js";

const APP = "http://localhost:5173";

/** The tippecanoe fixture: zooms 1-4, one tile per zoom, 4/8/5 holds all three points. */
const FIXTURE = new Uint8Array(readFileSync(new URL("./fixtures/places.pmtiles", import.meta.url)));

const USER_TABLES = `
  create schema city;
  create table city.points (id integer primary key, name text, geom geometry(Point, 4326) not null);
  insert into city.points values (1, 'Berlin', ST_SetSRID(ST_MakePoint(13.4, 52.5), 4326));
  create table city.secret (id integer primary key, geom geometry(Point, 4326) not null);
  create table city.imagery (id integer primary key, geom geometry(Point, 4326) not null);
  create table city.plain (id integer primary key, geom geometry(Point, 4326) not null);
  grant usage on schema city to karta_app;
  grant select on all tables in schema city to karta_app;
`;

// biome-ignore lint/suspicious/noExplicitAny: response bodies are checked field by field.
const json = async (res: Response): Promise<any> => res.json();

describe.skipIf(!adminUrl)("published mode (integration)", () => {
  let testDb: TestDatabase;
  let db: Db;
  let queue: FakeQueue;
  let jobs: JobService;
  let registry: LayerRegistry;
  let adminId: string;
  const ids: Record<string, string> = {};
  const objects = new Map<string, Uint8Array>();
  const tokens = createTileTokenService({ secret: "t".repeat(40), ttlSeconds: 300 });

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
    for (const table of ["points", "secret", "imagery", "plain"]) {
      const layer = await registry.registerTable({ schema: "city", table });
      ids[table] = layer.id;
    }
    await registry.update(id("points"), { visibility: "public" }, null);
    await testDb.query("superuser", "update karta.layers set kind = 'raster' where id = $1", [
      id("imagery"),
    ]);
  });

  afterAll(async () => {
    await db?.$client.end();
    await testDb?.drop();
  });

  beforeEach(async () => {
    queue.enqueued.length = 0;
    await testDb.query("superuser", "delete from karta.jobs");
  });

  function id(table: string): string {
    const value = ids[table];
    if (!value) throw new Error(`no layer for ${table}`);
    return value;
  }

  function api() {
    const user: CurrentUser = {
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
          h.get("x-test-user") === "editor" ? { ...user, role: "editor", isAdmin: false } : user,
        publicAppUrl: APP,
        registry,
        uploads: unusedService(),
        jobs,
        tokens,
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
        headers: { "x-test-user": who, "content-type": "application/json", origin: APP },
        ...(body !== undefined
          ? { body: typeof body === "string" ? body : JSON.stringify(body) }
          : {}),
      });
  }

  /** What the worker's completing transaction does (D-078), as karta_worker. */
  async function completeBuild(
    table: string,
    build: { id: string; minZoom?: number; maxZoom?: number; bounds?: number[]; jobId?: string },
  ): Promise<string> {
    const key = `builds/${id(table)}/${build.id}.pmtiles`;
    objects.set(key, FIXTURE);
    await testDb.query(
      "karta_worker",
      `with prev as (
         update karta.builds set superseded_at = now()
         where id = (select current_build_id from karta.layers where id = $2)
       ),
       ins as (
         insert into karta.builds (id, layer_id, format, storage_key, size, min_zoom, max_zoom, bounds, job_id)
         values ($1, $2, 'pmtiles', $3, $4, $5, $6, $7, $8)
       )
       select 1`,
      [
        build.id,
        id(table),
        key,
        FIXTURE.byteLength,
        build.minZoom ?? 1,
        build.maxZoom ?? 4,
        build.bounds ?? [2.35, 41.9, 13.4, 52.5],
        build.jobId ?? null,
      ],
    );
    await testDb.query(
      "karta_worker",
      "update karta.layers set current_build_id = $1, mode = 'published' where id = $2",
      [build.id, id(table)],
    );
    return key;
  }

  async function layerRow(table: string) {
    const { rows } = await testDb.query(
      "superuser",
      "select mode::text, current_build_id, revision::integer, cache_max_age_seconds from karta.layers where id = $1",
      [id(table)],
    );
    return rows[0];
  }

  async function reset(table: string) {
    await testDb.query(
      "superuser",
      "update karta.layers set mode = 'live', current_build_id = null where id = $1",
      [id(table)],
    );
    await testDb.query("superuser", "delete from karta.builds where layer_id = $1", [id(table)]);
  }

  const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

  describe("POST /api/layers/:id/publish", () => {
    it("validates the layer and the zoom", async () => {
      const call = api();
      const code = async (res: Response) => `${res.status} ${(await json(res)).error}`;
      expect(await code(await call("POST", `/layers/${id("imagery")}/publish`, {}))).toBe(
        "409 mode_not_supported",
      );
      for (const maxZoom of [17, -1, 1.5]) {
        expect(await code(await call("POST", `/layers/${id("plain")}/publish`, { maxZoom }))).toBe(
          "400 invalid_max_zoom",
        );
      }
      await registry.update(id("plain"), { minZoom: 5, maxZoom: 10 }, null);
      expect(await code(await call("POST", `/layers/${id("plain")}/publish`, { maxZoom: 4 }))).toBe(
        "400 invalid_max_zoom",
      );
      expect(
        await code(await call("POST", `/layers/${id("plain")}/publish`, { maxZoom: 11 })),
      ).toBe("400 invalid_max_zoom");
      expect(await code(await call("POST", `/layers/${id("plain")}/publish`, { other: 1 }))).toBe(
        "400 invalid_body",
      );
      expect((await call("POST", `/layers/${id("plain")}/publish`, {}, "editor")).status).toBe(404);
      expect(queue.enqueued).toHaveLength(0);

      // The default is the layer's maximum, capped at 14.
      const res = await call("POST", `/layers/${id("plain")}/publish`);
      expect(res.status).toBe(202);
      const { job } = await json(res);
      expect(job).toMatchObject({
        type: "vector_tile_build",
        status: "queued",
        layerId: id("plain"),
      });
      expect(queue.enqueued).toEqual([
        {
          task: "vector_tile_build",
          input: { job_id: job.id, layer_id: id("plain"), max_zoom: 10 },
          runId: "run-1",
        },
      ]);
      const { rows } = await testDb.query("superuser", "select created_by from karta.jobs");
      expect(rows).toEqual([{ created_by: adminId }]);
      await registry.update(id("plain"), { minZoom: 0, maxZoom: 22 }, null);
    });

    it("returns the queued build instead of a second one, but not a running one", async () => {
      const call = api();
      const first = await json(
        await call("POST", `/layers/${id("points")}/publish`, { maxZoom: 12 }),
      );
      expect(queue.enqueued[0]?.input.max_zoom).toBe(12);
      const again = await call("POST", `/layers/${id("points")}/publish`, { maxZoom: 16 });
      expect(again.status).toBe(202);
      expect((await json(again)).job.id).toBe(first.job.id);
      expect(queue.enqueued).toHaveLength(1);

      // Concurrent publishes record one job.
      await testDb.query("superuser", "delete from karta.jobs");
      const both = await Promise.all([
        call("POST", `/layers/${id("points")}/publish`, {}),
        call("POST", `/layers/${id("points")}/publish`, {}),
      ]);
      const jobIds = await Promise.all(both.map(async (r) => (await json(r)).job.id));
      expect(jobIds[0]).toBe(jobIds[1]);
      expect(queue.enqueued).toHaveLength(2);
      expect(queue.enqueued[1]?.input.max_zoom).toBe(14);

      // Running: a new one is queued behind it.
      await testDb.query("superuser", "update karta.jobs set status = 'running'");
      const next = await json(await call("POST", `/layers/${id("points")}/publish`, {}));
      expect(next.job.id).not.toBe(jobIds[0]);
      expect(queue.enqueued).toHaveLength(3);
    });
  });

  describe("PATCH /api/layers/:id", () => {
    it("refuses mode published: a build publishes", async () => {
      const res = await api()("PATCH", `/layers/${id("plain")}`, { mode: "published" });
      expect(res.status).toBe(400);
      expect((await json(res)).error).toBe("use_publish");
    });

    it("leaving published clears the pointer and supersedes the build, without a new revision", async () => {
      await reset("plain");
      await completeBuild("plain", { id: uuid(1) });
      const before = await layerRow("plain");
      expect(before).toMatchObject({ mode: "published", current_build_id: uuid(1) });

      // Already published: saying so again changes nothing.
      const same = await api()("PATCH", `/layers/${id("plain")}`, {
        mode: "published",
        title: "Plain",
      });
      expect(same.status).toBe(200);
      expect((await json(same)).layer).toMatchObject({
        mode: "published",
        currentBuildId: uuid(1),
      });

      const res = await api()("PATCH", `/layers/${id("plain")}`, { mode: "live" });
      expect(res.status).toBe(200);
      expect((await json(res)).layer).toMatchObject({ mode: "live", currentBuildId: null });
      const after = await layerRow("plain");
      expect(after).toMatchObject({
        mode: "live",
        current_build_id: null,
        revision: before.revision,
      });
      const { rows } = await testDb.query(
        "superuser",
        "select superseded_at from karta.builds where id = $1",
        [uuid(1)],
      );
      expect(rows[0].superseded_at).toBeInstanceOf(Date);

      // To cached: the M6 rules apply (a maximum age by default); no purge for the build.
      await completeBuild("plain", { id: uuid(2) });
      const cached = await json(await api()("PATCH", `/layers/${id("plain")}`, { mode: "cached" }));
      expect(cached.layer).toMatchObject({
        mode: "cached",
        currentBuildId: null,
        cacheMaxAgeSeconds: 3600,
      });
      expect(queue.enqueued).toHaveLength(0);
      await reset("plain");
    });
  });

  describe("DELETE /api/layers/:id", () => {
    it("keeps a deleted layer's builds, superseded now, for cleanup after the grace period", async () => {
      // A throwaway copy of a test layer, published with one build.
      const doomed = uuid(900);
      await testDb.query(
        "superuser",
        `insert into karta.layers
         select (jsonb_populate_record(null::karta.layers, to_jsonb(l) || jsonb_build_object(
           'id', $1::uuid, 'slug', 'doomed', 'source_table', null,
           'current_build_id', null, 'mode', 'live'))).*
         from karta.layers l where l.id = $2`,
        [doomed, id("plain")],
      );
      const build = uuid(901);
      await testDb.query(
        "karta_worker",
        `insert into karta.builds (id, layer_id, format, storage_key, size, min_zoom, max_zoom)
         values ($1, $2, 'pmtiles', $3, 1, 0, 4)`,
        [build, doomed, `builds/${doomed}/${build}.pmtiles`],
      );
      await testDb.query(
        "karta_worker",
        "update karta.layers set current_build_id = $1, mode = 'published' where id = $2",
        [build, doomed],
      );

      const res = await api()("DELETE", `/layers/${doomed}`);
      expect(res.status).toBe(200);
      const { rows } = await testDb.query(
        "superuser",
        "select layer_id, superseded_at > now() - interval '1 minute' as just_now from karta.builds where id = $1",
        [build],
      );
      expect(rows).toEqual([{ layer_id: null, just_now: true }]);
      await testDb.query("superuser", "delete from karta.builds where id = $1", [build]);
    });
  });

  describe("GET /api/layers/:id/builds", () => {
    it("lists builds newest first with the current one and the job to show", async () => {
      await reset("plain");
      const call = api();
      const list = async () => json(await call("GET", `/layers/${id("plain")}/builds`));
      expect(await list()).toEqual({ builds: [], currentBuildId: null, activeJob: null });
      expect((await call("GET", `/layers/${id("plain")}/builds`, undefined, "editor")).status).toBe(
        404,
      );
      expect((await call("GET", `/layers/${uuid(99)}/builds`)).status).toBe(404);

      // Queued, then running: shown.
      const { job } = await json(await call("POST", `/layers/${id("plain")}/publish`, {}));
      expect((await list()).activeJob).toMatchObject({ id: job.id, status: "queued" });
      await testDb.query("superuser", "update karta.jobs set status = 'running', progress = 0.5");
      expect((await list()).activeJob).toMatchObject({
        id: job.id,
        status: "running",
        progress: 0.5,
      });

      // The worker completes it.
      await completeBuild("plain", { id: uuid(10), jobId: job.id });
      await testDb.query(
        "superuser",
        "update karta.jobs set status = 'succeeded', finished_at = now() where id = $1",
        [job.id],
      );
      let body = await list();
      expectDocumented("listLayerBuilds", 200, body);
      expect(body.activeJob).toBeNull();
      expect(body.currentBuildId).toBe(uuid(10));
      expect(body.builds).toHaveLength(1);
      expect(body.builds[0]).toMatchObject({
        id: uuid(10),
        format: "pmtiles",
        size: FIXTURE.byteLength,
        minZoom: 1,
        maxZoom: 4,
        bounds: [2.35, 41.9, 13.4, 52.5],
        jobId: job.id,
        supersededAt: null,
      });
      expect(Object.keys(body.builds[0]).sort()).toEqual([
        "bounds",
        "createdAt",
        "encoding",
        "format",
        "id",
        "jobId",
        "maxZoom",
        "minZoom",
        "size",
        "supersededAt",
        "tileEncoding",
        "tilesSize",
      ]);
      expect(body.builds[0]).toMatchObject({ tilesSize: null, tileEncoding: null, encoding: null });

      // A rebuild that fails after the newest build: shown, with its error.
      const failed = await json(await call("POST", `/layers/${id("plain")}/publish`, {}));
      await testDb.query(
        "superuser",
        "update karta.jobs set status = 'failed', error = 'The worker cannot read city.plain.', finished_at = now() where id = $1",
        [failed.job.id],
      );
      body = await list();
      expect(body.activeJob).toMatchObject({
        id: failed.job.id,
        status: "failed",
        error: "The worker cannot read city.plain.",
      });

      // A newer build hides it again; the old one is superseded.
      await completeBuild("plain", { id: uuid(11) });
      body = await list();
      expect(body.activeJob).toBeNull();
      expect(body.builds.map((b: { id: string }) => b.id)).toEqual([uuid(11), uuid(10)]);
      expect(body.builds[1].supersededAt).not.toBeNull();
      expect(body.currentBuildId).toBe(uuid(11));
      await reset("plain");
    });
  });

  describe("jobs", () => {
    it("refuses to retry a cleanup run, and retries a failed build", async () => {
      const { rows } = await testDb.query(
        "superuser",
        `insert into karta.jobs (id, type, status, payload, error, finished_at)
         values (gen_random_uuid(), 'cleanup', 'failed', '{}'::jsonb, 'boom', now()) returning id`,
      );
      const cleanup = rows[0].id;
      const res = await api()("POST", `/jobs/${cleanup}/retry`);
      expect(res.status).toBe(409);
      expect(await json(res)).toMatchObject({
        error: "job_not_retryable",
        message: "The next cleanup runs on schedule.",
      });
      // Hidden from the default list, like the purge.
      const listed = await json(await api()("GET", "/jobs"));
      expect(listed.jobs.map((j: { id: string }) => j.id)).not.toContain(cleanup);
      const all = await json(await api()("GET", "/jobs?maintenance=true"));
      expect(all.jobs.map((j: { id: string }) => j.id)).toContain(cleanup);

      const build = await json(await api()("POST", `/layers/${id("plain")}/publish`, {}));
      await testDb.query("superuser", "update karta.jobs set status = 'failed' where id = $1", [
        build.job.id,
      ]);
      const retried = await api()("POST", `/jobs/${build.job.id}/retry`);
      expect(retried.status).toBe(200);
      expect((await json(retried)).job.status).toBe("queued");
      // The default list shows builds.
      const visible = await json(await api()("GET", "/jobs"));
      expect(visible.jobs.map((j: { id: string }) => j.id)).toContain(build.job.id);
    });
  });

  describe("the catalog and the tile path", () => {
    const catalog = {
      layerBySlug: async (slug: string) => (await loadCatalog(db)).layersBySlug.get(slug),
      current: () => loadCatalog(db),
      listening: true,
    };

    function app() {
      const store = rangedStore(objects);
      const tiles = createTileService(db, createLiveTileEngine(db), {
        pmtiles: createPmtilesReader(store, { cacheBytes: 1024 * 1024 }),
      });
      const presigned: { key: string; expiresIn: number }[] = [];
      const hono = new Hono();
      hono.route(
        "/ogc",
        ogcRoutes({
          catalog,
          tiles,
          tokens,
          baseUrl: `${APP}/ogc`,
          pubBaseUrl: `${APP}/pub`,
          bundledFonts: [],
        }),
      );
      hono.route(
        "/pub",
        pubRoutes({
          catalog,
          tokens,
          basemapStyles: unusedService(),
          ogcBaseUrl: `${APP}/ogc`,
          pubBaseUrl: `${APP}/pub`,
          glyphs: noBundledGlyphs,
          storage: {
            get: store.get,
            async presignGet(key, { expiresIn }) {
              presigned.push({ key, expiresIn });
              return `http://storage.test/karta/${key}?X-Amz-Expires=${expiresIn}`;
            },
          },
          signedUrlTtlSeconds: 600,
        }),
      );
      return { hono, store, presigned };
    }

    const slug = async (table: string) => (await loadCatalog(db)).layersById.get(id(table))?.slug;

    it("carries the current build in the catalog", async () => {
      await reset("points");
      await completeBuild("points", { id: uuid(20) });
      const layer = (await loadCatalog(db)).layersById.get(id("points"));
      expect(layer?.build).toEqual({
        id: uuid(20),
        sourceTable: null,
        storageKey: `builds/${id("points")}/${uuid(20)}.pmtiles`,
        format: "pmtiles",
        minZoom: 1,
        maxZoom: 4,
        bounds: [2.35, 41.9, 13.4, 52.5],
      });
      expect((await loadCatalog(db)).layersById.get(id("plain"))?.build).toBeUndefined();
    });

    it("serves tiles from the build with its headers", async () => {
      await reset("points");
      await completeBuild("points", { id: uuid(21) });
      const { hono, store } = app();
      const s = await slug("points");
      const url = (z: number, x: number, y: number) =>
        `/ogc/collections/${s}/tiles/WebMercatorQuad/${z}/${y}/${x}`;

      const gz = await hono.request(url(4, 8, 5), { headers: { "accept-encoding": "gzip, br" } });
      expect(gz.status).toBe(200);
      expect(gz.headers.get("content-encoding")).toBe("gzip");
      expect(gz.headers.get("x-karta-build")).toBe(uuid(21));
      expect(gz.headers.get("x-karta-cache")).toBeNull();
      expect(gz.headers.get("cache-control")).toBe("public, no-cache");
      expect(gz.headers.get("vary")).toBe("Accept-Encoding");
      expect(gz.headers.get("content-type")).toBe("application/vnd.mapbox-vector-tile");
      const etag = publishedEtag(uuid(21), zxyToTileId(4, 8, 5));
      expect(gz.headers.get("etag")).toBe(etag);
      const zipped = new Uint8Array(await gz.arrayBuffer());

      // An address that names the build may be kept; one of an older build may not (D-242).
      const named = await hono.request(`${url(4, 8, 5)}?build=${uuid(21)}`);
      expect(named.headers.get("cache-control")).toBe("private, max-age=604800, immutable");
      const older = await hono.request(`${url(4, 8, 5)}?build=${uuid(20)}`);
      expect(older.status).toBe(200);
      expect(older.headers.get("cache-control")).toBe("public, no-cache");

      const plain = await hono.request(url(4, 8, 5));
      expect(plain.headers.get("content-encoding")).toBeNull();
      expect(new Uint8Array(await plain.arrayBuffer())).toEqual(new Uint8Array(gunzipSync(zipped)));

      const reads = store.reads.length;
      const notModified = await hono.request(url(4, 8, 5), { headers: { "if-none-match": etag } });
      expect(notModified.status).toBe(304);
      expect(notModified.headers.get("x-karta-build")).toBe(uuid(21));
      expect(store.reads.length).toBe(reads);

      // Absent inside the zooms: empty. Outside: 404, as TileJSON tells clients to overzoom.
      expect((await hono.request(url(4, 0, 0))).status).toBe(204);
      expect((await hono.request(url(5, 17, 10))).status).toBe(404);
      expect((await hono.request(url(0, 0, 0))).status).toBe(404);
    });

    it("gives TileJSON and styles the build's zooms and bounds", async () => {
      await reset("points");
      await completeBuild("points", { id: uuid(22), minZoom: 2, maxZoom: 6, bounds: [1, 2, 3, 4] });
      const { hono } = app();
      const s = await slug("points");
      const tj = await json(
        await hono.request(`/ogc/collections/${s}/tiles/WebMercatorQuad?f=tilejson`),
      );
      expect(tj).toMatchObject({ minzoom: 2, maxzoom: 6, bounds: [1, 2, 3, 4] });
      expect(tj.tiles[0]).toBe(`${APP}/ogc/collections/${s}/tiles/WebMercatorQuad/{z}/{y}/{x}`);

      const style = await json(await hono.request(`/pub/layers/${s}/style.json?basemap=none`));
      const source = style.sources[`karta:${s}`];
      expect(source).toMatchObject({ minzoom: 2, maxzoom: 6, bounds: [1, 2, 3, 4] });

      // Back to live: the layer's own zooms again.
      await api()("PATCH", `/layers/${id("points")}`, { mode: "live" });
      const live = await json(
        await hono.request(`/ogc/collections/${s}/tiles/WebMercatorQuad?f=tilejson`),
      );
      expect(live).toMatchObject({ minzoom: 0, maxzoom: 22 });
    });

    describe("GET /pub/layers/:slug/build.pmtiles", () => {
      it("redirects to a signed URL for a public layer, and 404s when not published", async () => {
        await reset("points");
        const { hono, presigned } = app();
        const s = await slug("points");
        expect((await hono.request(`/pub/layers/${s}/build.pmtiles`)).status).toBe(404);

        const key = await completeBuild("points", { id: uuid(30) });
        const res = await hono.request(`/pub/layers/${s}/build.pmtiles`);
        expect(res.status).toBe(302);
        expect(res.headers.get("location")).toBe(
          `http://storage.test/karta/${key}?X-Amz-Expires=600`,
        );
        expect(res.headers.get("cache-control")).toBe("private, max-age=60");
        expect(presigned).toEqual([{ key, expiresIn: 600 }]);
        const head = await hono.request(`/pub/layers/${s}/build.pmtiles`, { method: "HEAD" });
        expect(head.status).toBe(302);
        // CORS lets PMTiles clients send Range.
        const pre = await hono.request(`/pub/layers/${s}/build.pmtiles`, {
          method: "OPTIONS",
          headers: {
            origin: "http://elsewhere.test",
            "access-control-request-method": "GET",
            "access-control-request-headers": "range",
          },
        });
        expect(pre.headers.get("access-control-allow-headers")?.toLowerCase()).toContain("range");
        expect((await hono.request("/pub/layers/nope/build.pmtiles")).status).toBe(404);
      });

      it("checks access as the tile path does: tokens, ?map= and refusals", async () => {
        await reset("secret");
        const key = await completeBuild("secret", { id: uuid(31) });
        const { hono } = app();
        const s = await slug("secret");
        const path = `/pub/layers/${s}/build.pmtiles`;

        expect((await hono.request(path)).status).toBe(404);
        const editor = (await tokens.issue({ sub: "u", teams: [], admin: false })).token;
        expect((await hono.request(`${path}?token=${editor}`)).status).toBe(404);
        expect((await hono.request(`${path}?token=bad`)).status).toBe(401);

        const admin = (await tokens.issue({ sub: adminId, teams: [], admin: true })).token;
        const withToken = await hono.request(path, {
          headers: { authorization: `Bearer ${admin}` },
        });
        expect(withToken.status).toBe(302);
        expect(withToken.headers.get("location")).toContain(key);
        expect(withToken.headers.get("vary")).toBe("Authorization");

        // Through a public map that holds it.
        const { rows } = await testDb.query(
          "superuser",
          `insert into karta.maps (slug, title, visibility) values ('pub-map', 'Pub', 'public') returning id`,
        );
        await testDb.query(
          "superuser",
          "insert into karta.map_layers (map_id, layer_id, position) values ($1, $2, 0)",
          [rows[0].id, id("secret")],
        );
        // Not opened by it (D-170), then opened.
        expect((await hono.request(`${path}?map=pub-map`)).status).toBe(404);
        await testDb.query(
          "superuser",
          "update karta.maps set opened_layer_ids = $2 where id = $1",
          [rows[0].id, [id("secret")]],
        );
        expect((await hono.request(`${path}?map=pub-map`)).status).toBe(302);
        await testDb.query("superuser", "delete from karta.maps where id = $1", [rows[0].id]);
        expect((await hono.request(`${path}?map=pub-map`)).status).toBe(404);

        // A team's whole-layer read opens the file; a row rule cannot apply
        // to a file read whole, so it never does (D-043, D-086).
        const readers = (
          await testDb.query(
            "superuser",
            "insert into karta.teams (name) values ('Readers') returning id",
          )
        ).rows[0].id;
        const asReader = (await tokens.issue({ sub: "u", teams: [readers], admin: false })).token;
        await testDb.query(
          "superuser",
          "insert into karta.permissions (team_id, layer_id, action) values ($1, $2, 'read')",
          [readers, id("secret")],
        );
        expect((await hono.request(`${path}?token=${asReader}`)).status).toBe(302);
        await testDb.query(
          "superuser",
          `update karta.permissions set row_filter = '{"attr":"id","op":"eq","value":1}'
           where layer_id = $1`,
          [id("secret")],
        );
        expect((await hono.request(`${path}?token=${asReader}`)).status).toBe(404);
        await testDb.query("superuser", "delete from karta.permissions where layer_id = $1", [
          id("secret"),
        ]);
        await reset("secret");
      });
    });
  });

  describe.skipIf(process.env.KARTA_TEST_STORAGE !== "true")("with RustFS", () => {
    it("reads a tile by range and signs a URL that serves ranges", async () => {
      const storage = createStorage(
        {
          endpoint: process.env.KARTA_STORAGE_ENDPOINT ?? "",
          bucket: process.env.KARTA_STORAGE_BUCKET ?? "",
          prefix: process.env.KARTA_STORAGE_PREFIX
            ? `${process.env.KARTA_STORAGE_PREFIX.replace(/\/+$/, "")}/`
            : "",
          region: process.env.KARTA_STORAGE_REGION ?? "us-east-1",
          accessKey:
            process.env.KARTA_STORAGE_ADMIN_ACCESS_KEY ||
            (process.env.KARTA_STORAGE_ACCESS_KEY ?? ""),
          secretKey:
            process.env.KARTA_STORAGE_ADMIN_SECRET_KEY ||
            (process.env.KARTA_STORAGE_SECRET_KEY ?? ""),
        },
        process.env.KARTA_PUBLIC_STORAGE_URL ?? "",
      );
      const key = `smoke/${crypto.randomUUID()}/builds/${uuid(40)}.pmtiles`;
      await storage.put(key, FIXTURE);
      try {
        const reader = createPmtilesReader(storage, { cacheBytes: 1024 * 1024 });
        const build = {
          id: uuid(40),
          storageKey: key,
          format: "pmtiles" as const,
          minZoom: 1,
          maxZoom: 4,
          bounds: null,
        };
        const tile = await reader.tile(build, 4, 8, 5);
        expect(tile?.bytes.byteLength).toBeGreaterThan(0);
        expect(await reader.tile(build, 4, 0, 0)).toBeNull();
        const url = await storage.presignGet(key, { expiresIn: 60 });
        const ranged = await fetch(url, { headers: { range: "bytes=0-6" } });
        expect(ranged.status).toBe(206);
        expect(new TextDecoder().decode(await ranged.arrayBuffer())).toBe("PMTiles");
      } finally {
        await storage.delete(key);
      }
    });
  });
});
