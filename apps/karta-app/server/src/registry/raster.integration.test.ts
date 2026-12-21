/**
 * Uploaded rasters through /api (D-102 to D-106): the upload's kind and its
 * raster_build job, a raster layer as the worker writes it, the catalog,
 * the layer JSON, mode refusals, Reprocess, the COG download, exports,
 * styles and delete. The build itself runs on the worker; here its rows are
 * written by hand, as karta_worker.
 */
import { randomUUID } from "node:crypto";
import { Hono } from "hono";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { CurrentUser } from "../auth/guard.js";
import { loadCatalog } from "../catalog/cache.js";
import { createDb, type Db } from "../db/client.js";
import { setupDatabase } from "../db/setup.js";
import { createExportService } from "../exports/service.js";
import { createJobService } from "../jobs/service.js";
import { createPermissionService } from "../permissions/service.js";
import { apiRoutes } from "../routes/api.js";
import { createStyleService } from "../styles/service.js";
import { unusedService } from "../testing/catalog.js";
import { type FakeQueue, type FakeStorage, fakeQueue, fakeStorage } from "../testing/fakes.js";
import { expectDocumented } from "../testing/openapi.js";
import { adminUrl, createTestDatabase, type TestDatabase } from "../testing/pg.js";
import { createTileTokenService } from "../tiles/token.js";
import { createUploadService } from "../uploads/service.js";
import { createLayerRegistry } from "./layers.js";
import { demStartingStyle } from "./starting-styles.js";

const APP = "http://localhost:5173";

// biome-ignore lint/suspicious/noExplicitAny: response bodies are checked field by field.
const json = async (res: Response): Promise<any> => res.json();

/** What the worker's inspection stores (contract: `layers.raster`). */
const INSPECTION = {
  driver: "GTiff",
  width: 100,
  height: 80,
  bands: [
    {
      index: 1,
      type: "Float32",
      nodata: -9999,
      min: 10,
      max: 2010,
      mean: 500,
      colorInterpretation: "Gray",
      hasColorTable: false,
    },
  ],
  crs: "EPSG:4326",
  resolution: [0.001, 0.001],
  extent4326: [13, 52, 13.1, 52.08],
};

describe.skipIf(!adminUrl)("raster layers (integration)", () => {
  let testDb: TestDatabase;
  let db: Db;
  let app: Hono;
  let queue: FakeQueue;
  let storage: FakeStorage;
  const users: Record<string, CurrentUser> = {};
  let viewerRole: string;

  beforeAll(async () => {
    testDb = await createTestDatabase();
    await setupDatabase({
      migrationDatabaseUrl: testDb.urlFor("karta_owner"),
      dataSchema: "karta_data",
    });
    const roles = await testDb.query(
      "superuser",
      `select (select id from karta.roles where is_admin order by created_at limit 1) as admin,
         (select id from karta.roles where name = 'Viewer') as viewer`,
    );
    const adminRole: string = roles.rows[0].admin;
    viewerRole = roles.rows[0].viewer;
    const inserted = await testDb.query(
      "superuser",
      `insert into karta.users (name, email, role_id) values
         ('Ada', 'ada@example.test', $1), ('Vic', 'vic@example.test', $2)
       returning id, name, email`,
      [adminRole, viewerRole],
    );
    for (const row of inserted.rows) {
      const isAdmin = row.name === "Ada";
      users[String(row.name).toLowerCase()] = {
        id: row.id,
        email: row.email,
        name: row.name,
        roleId: isAdmin ? adminRole : viewerRole,
        roleName: isAdmin ? "Admin" : "Viewer",
        isAdmin,
      };
    }
    db = createDb(testDb.urlFor("karta_app"), "5s");
    queue = fakeQueue();
    storage = fakeStorage();
    const jobs = createJobService(db, queue);
    const registry = createLayerRegistry(db, { dataSchema: "karta_data", jobs });
    const permissions = createPermissionService(db);
    const catalog = { current: () => loadCatalog(db) };
    app = new Hono();
    app.route(
      "/api",
      apiRoutes({
        authHandler: async () => new Response(null),
        resolveUser: async (h) => users[h.get("x-test-user") ?? "ada"] ?? null,
        publicAppUrl: APP,
        registry,
        uploads: createUploadService(db, storage, jobs, { maxBytes: 1024 * 1024 }),
        jobs,
        tokens: createTileTokenService({ secret: "t".repeat(40), ttlSeconds: 300 }),
        styles: createStyleService(db, { pubBaseUrl: `${APP}/pub` }),
        spriteSets: unusedService(),
        fonts: unusedService(),
        maps: unusedService(),
        basemaps: unusedService(),
        apiKeys: unusedService(),
        users: unusedService(),
        roles: unusedService(),
        permissions,
        catalog,
        exports: createExportService({
          db,
          jobs,
          storage,
          data: unusedService(),
          catalog,
          permissions,
          settings: { ttlHours: 168, maxFeatures: 1000, signedUrlTtlSeconds: 300 },
        }),
      }),
    );
  });

  afterAll(async () => {
    await db?.$client.end();
    await testDb?.drop();
  });

  beforeEach(() => {
    queue.enqueued.length = 0;
    storage.presigned.length = 0;
  });

  const api = (method: string, url: string, body?: unknown, who = "ada") =>
    app.request(`/api${url}`, {
      method,
      headers: { "x-test-user": who, "content-type": "application/json", origin: APP },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
  const error = async (res: Response) => `${res.status} ${(await json(res)).error}`;
  const sql = (text: string, params?: unknown[]) => testDb.query("superuser", text, params);

  /** Creates an upload and puts its file in storage; returns its id. */
  async function upload(filename: string): Promise<string> {
    const res = await api("POST", "/uploads", { filename, size: 10, contentType: "" });
    expect(res.status).toBe(201);
    const created = await json(res);
    expectDocumented("createUpload", 201, created);
    const id: string = created.upload.id;
    const { rows } = await sql("select storage_key from karta.uploads where id = $1", [id]);
    storage.objects.set(rows[0].storage_key, 10);
    return id;
  }

  /** The raster layer, its default style and its build, as raster_build's completion writes them (D-049). */
  async function workerRaster(slug: string, uploadId: string, dem: boolean): Promise<string> {
    const layerId = randomUUID();
    const buildId = randomUUID();
    const settings = dem ? { kind: "data", elevation: true } : { kind: "imagery" };
    const raster = {
      inspection: INSPECTION,
      settings,
      proposed: settings,
      ...(dem ? { statistics: { min: 10, max: 2010 } } : {}),
    };
    const encoding = dem
      ? { scale: 2000 / (2 ** 24 - 2), offset: 10 - 2000 / (2 ** 24 - 2) }
      : null;
    const style = dem
      ? demStartingStyle({
          elevation: true,
          range: { min: 10, max: 2010 },
          offset: encoding?.offset,
        })
      : { layers: [{ id: "raster", type: "raster" }] };
    const worker = (text: string, params: unknown[]) => testDb.query("karta_worker", text, params);
    await worker(
      `insert into karta.layers (id, slug, kind, source_type, upload_id, title, visibility, mode,
         extent, min_zoom, max_zoom, raster)
       values ($1, $2, 'raster', 'upload', $3, $2, 'private', 'live', $4, 10, 14, $5)`,
      [layerId, slug, uploadId, [13, 52, 13.1, 52.08], JSON.stringify(raster)],
    );
    await worker(
      `with s as (insert into karta.styles (layer_id, name, spec) values ($1, 'Default', $2) returning id)
       update karta.layers set default_style_id = (select id from s) where id = $1`,
      [layerId, JSON.stringify(style)],
    );
    await worker(
      `insert into karta.builds (id, layer_id, format, storage_key, size, min_zoom, max_zoom, bounds,
         tiles_key, tiles_size, tile_encoding, encoding)
       values ($1, $2, 'cog', $3, 5000, 10, 14, $4, $5, 3000, $6, $7)`,
      [
        buildId,
        layerId,
        `builds/${layerId}/${buildId}.tif`,
        [13, 52, 13.1, 52.08],
        `builds/${layerId}/${buildId}.pmtiles`,
        dem ? "dem" : "image",
        encoding ? JSON.stringify(encoding) : null,
      ],
    );
    await worker(
      "update karta.layers set current_build_id = $1, mode = 'published' where id = $2",
      [buildId, layerId],
    );
    return layerId;
  }

  describe("uploads (D-106)", () => {
    it("records a raster_build for a raster, and for a zip completed as one", async () => {
      const tif = await upload("Elevation DEM.tif");
      const res = await api("POST", `/uploads/${tif}/complete`);
      expect(res.status).toBe(200);
      const completed = await json(res);
      expectDocumented("completeUpload", 200, completed);
      expect(completed.job).toMatchObject({ type: "raster_build", uploadId: tif });
      expect(queue.enqueued.at(-1)).toMatchObject({
        task: "raster_build",
        input: { upload_id: tif },
      });

      const zipRaster = await upload("grid.zip");
      const r2 = await api("POST", `/uploads/${zipRaster}/complete`, { kind: "raster" });
      expect((await json(r2)).job.type).toBe("raster_build");
      const zipVector = await upload("roads.zip");
      expect((await json(await api("POST", `/uploads/${zipVector}/complete`, {}))).job.type).toBe(
        "vector_ingest",
      );

      const wrong = await upload("photo.tiff");
      expect(await error(await api("POST", `/uploads/${wrong}/complete`, { kind: "vector" }))).toBe(
        "400 invalid_kind",
      );
      const { rows } = await sql("select status::text from karta.uploads where id = $1", [wrong]);
      expect(rows[0].status).toBe("pending");
    });

    it("lists both extension sets", async () => {
      const settings = await json(await api("GET", "/uploads/settings"));
      expectDocumented("getUploadSettings", 200, settings);
      expect(settings.rasterExtensions).toEqual([".tif", ".tiff", ".jp2", ".img", ".asc"]);
      expect(settings.vectorExtensions).toContain(".zip");
      expect(settings.extensions).toEqual([
        ...settings.vectorExtensions,
        ...settings.rasterExtensions,
      ]);
    });
  });

  describe("a raster layer", () => {
    let demId: string;
    let imageryId: string;

    beforeAll(async () => {
      demId = await workerRaster("dem", await upload("dem.tif"), true);
      imageryId = await workerRaster("aerial", await upload("aerial.tif"), false);
    });

    it("is in the catalog with its build", async () => {
      const layer = (await loadCatalog(db)).layersById.get(demId);
      expect(layer?.build).toMatchObject({
        format: "cog",
        tileEncoding: "dem",
        tilesKey: expect.stringMatching(/\.pmtiles$/),
        encoding: { scale: expect.any(Number), offset: expect.any(Number) },
      });
      expect((await loadCatalog(db)).defaultStyles.get(demId)?.layers[0]?.type).toBe(
        "color-relief",
      );
    });

    it("has raster and build in its JSON", async () => {
      const read = await json(await api("GET", `/layers/${demId}`));
      expectDocumented("getLayer", 200, read);
      const { layer } = read;
      expect(layer.raster).toMatchObject({
        inspection: { driver: "GTiff" },
        settings: { kind: "data" },
        proposed: { kind: "data" },
      });
      expect(layer.build).toEqual({
        id: layer.currentBuildId,
        tileEncoding: "dem",
        encoding: { scale: expect.any(Number), offset: expect.any(Number) },
        minZoom: 10,
        maxZoom: 14,
        sizes: { cog: 5000, tiles: 3000 },
      });
      expect(layer.canExport).toBe(true);
      const list = await json(await api("GET", "/layers"));
      expectDocumented("listLayers", 200, list);
      const aerial = list.layers.find((l: { id: string }) => l.id === imageryId);
      expect(aerial.build).toMatchObject({ tileEncoding: "image", encoding: null });
    });

    it("has no other mode: mode changes, publish and the cache are refused (D-105)", async () => {
      expect(await error(await api("PATCH", `/layers/${demId}`, { mode: "cached" }))).toBe(
        "409 raster_always_published",
      );
      expect(await error(await api("PATCH", `/layers/${demId}`, { mode: "live" }))).toBe(
        "409 raster_always_published",
      );
      const same = await api("PATCH", `/layers/${demId}`, { mode: "published", title: "DEM" });
      expect(same.status).toBe(200);
      expect((await json(same)).layer.title).toBe("DEM");
      expect(await error(await api("POST", `/layers/${demId}/publish`))).toBe(
        "409 raster_always_published",
      );
      expect(await error(await api("DELETE", `/layers/${demId}/cache`))).toBe(
        "409 raster_always_published",
      );
    });

    it("is reprocessed with settings checked against its inspection (D-103)", async () => {
      expect(
        (await api("POST", `/layers/${demId}/reprocess`, { settings: {} }, "vic")).status,
      ).toBe(403);
      expect(await error(await api("POST", `/layers/${demId}/reprocess`, { settings: {} }))).toBe(
        "400 invalid_body",
      );
      const bad = await api("POST", `/layers/${demId}/reprocess`, {
        settings: { kind: "multiband", bands: [1, 2, 3] },
      });
      expect(bad.status).toBe(400);
      expect((await json(bad)).problems[0]).toMatch(/has 1 bands/);

      const res = await api("POST", `/layers/${demId}/reprocess`, {
        settings: { kind: "data", elevation: false, nodata: -9999 },
      });
      expect(res.status).toBe(202);
      const reprocessed = await json(res);
      expectDocumented("reprocessRaster", 202, reprocessed);
      const { job } = reprocessed;
      expect(job).toMatchObject({ type: "raster_build", layerId: demId, status: "queued" });
      const { rows } = await sql(
        "select l.upload_id, j.payload from karta.layers l join karta.jobs j on j.layer_id = l.id where j.id = $1",
        [job.id],
      );
      expect(rows[0].payload).toEqual({
        job_id: job.id,
        upload_id: rows[0].upload_id,
        layer_id: demId,
        settings: { kind: "data", elevation: false, nodata: -9999 },
      });
      expect(queue.enqueued.at(-1)?.task).toBe("raster_build");
      expect(
        await error(
          await api("POST", `/layers/${demId}/reprocess`, { settings: { kind: "data" } }),
        ),
      ).toBe("409 build_active");
      const builds = await json(await api("GET", `/layers/${demId}/builds`));
      expectDocumented("listLayerBuilds", 200, builds);
      expect(builds.activeJob).toMatchObject({ id: job.id, type: "raster_build" });
      expect(builds.builds[0]).toMatchObject({
        format: "cog",
        size: 5000,
        tilesSize: 3000,
        tileEncoding: "dem",
      });
      await sql("update karta.jobs set status = 'failed' where id = $1", [job.id]);
      // A vector layer is not reprocessed.
      expect(
        await error(
          await api("POST", `/layers/${randomUUID()}/reprocess`, { settings: { kind: "data" } }),
        ),
      ).toBe("404 layer_not_found");
    });

    it("downloads the COG for whoever may export it (D-105)", async () => {
      const res = await api("GET", `/layers/${demId}/cog/download`);
      expect(res.status).toBe(302);
      expect(res.headers.get("cache-control")).toBe("private, no-store");
      const { rows } = await sql("select storage_key from karta.builds where layer_id = $1", [
        demId,
      ]);
      expect(storage.presigned).toEqual([
        { kind: "get", key: rows[0].storage_key, options: { expiresIn: 300, filename: "dem.tif" } },
      ]);
      // Unreadable looks like no layer; read without export is refused.
      expect(await error(await api("GET", `/layers/${demId}/cog/download`, undefined, "vic"))).toBe(
        "404 layer_not_found",
      );
      const put = (exportAllowed: boolean) =>
        api("PUT", `/layers/${demId}/permissions/${viewerRole}`, {
          rowFilter: null,
          export: exportAllowed,
        });
      expect((await put(false)).status).toBe(200);
      expect(await error(await api("GET", `/layers/${demId}/cog/download`, undefined, "vic"))).toBe(
        "403 export_not_allowed",
      );
      expect((await put(true)).status).toBe(200);
      expect((await api("GET", `/layers/${demId}/cog/download`, undefined, "vic")).status).toBe(
        302,
      );
      expect(
        (await json(await api("GET", `/layers/${demId}`, undefined, "vic"))).layer.canExport,
      ).toBe(true);
    });

    it("refuses exports through the export API, pointing at the COG", async () => {
      const res = await api("POST", `/layers/${imageryId}/exports`, { format: "gpkg" });
      expect(res.status).toBe(409);
      expect(await json(res)).toMatchObject({
        error: "use_cog_download",
        address: `/api/layers/${imageryId}/cog/download`,
      });
      expect(await error(await api("POST", `/layers/${imageryId}/exports/estimate`, {}))).toBe(
        "409 use_cog_download",
      );
    });

    it("takes data styles on a dem, raster styles on imagery (D-104)", async () => {
      const created = await api("POST", `/layers/${demId}/styles`, { name: "Second" });
      expect(created.status).toBe(201);
      const style = await json(created);
      expectDocumented("createStyle", 201, style);
      const spec = style.style.spec;
      expect(spec.layers.map((l: { type: string }) => l.type)).toEqual([
        "color-relief",
        "hillshade",
      ]);
      const color = spec.layers[0].paint["color-relief-color"];
      // offset (just below min, where nodata decodes) is transparent, then min.
      expect(color[3]).toBeLessThan(10);
      expect(color[4]).toBe("rgba(0,0,0,0)");
      expect(color[5]).toBe(10);
      const raster = { layers: [{ id: "r", type: "raster" }] };
      expect(
        await error(await api("POST", `/layers/${demId}/styles`, { name: "R", spec: raster })),
      ).toBe("422 invalid_style");
      expect(
        (await api("POST", `/layers/${imageryId}/styles`, { name: "R", spec: raster })).status,
      ).toBe(201);
      expect(
        await error(
          await api("POST", `/layers/${imageryId}/styles`, {
            name: "C",
            spec: { layers: [spec.layers[0]] },
          }),
        ),
      ).toBe("422 invalid_style");
    });

    it("is deleted with its builds superseded and its upload kept", async () => {
      const { rows: before } = await sql("select upload_id from karta.layers where id = $1", [
        imageryId,
      ]);
      expect((await api("DELETE", `/layers/${imageryId}`)).status).toBe(204);
      const { rows } = await sql(
        "select layer_id, superseded_at from karta.builds where storage_key like $1",
        [`builds/${imageryId}/%`],
      );
      expect(rows).toHaveLength(1);
      expect(rows[0].layer_id).toBeNull();
      expect(rows[0].superseded_at).not.toBeNull();
      const { rows: up } = await sql("select status::text from karta.uploads where id = $1", [
        before[0].upload_id,
      ]);
      expect(up).toHaveLength(1);
      expect((await loadCatalog(db)).layersById.has(imageryId)).toBe(false);
    });
  });
});
