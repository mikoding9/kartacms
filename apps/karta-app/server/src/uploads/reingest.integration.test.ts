/**
 * Replacing an upload layer's data (re-ingest, D-116): completing an upload
 * with `replaceLayerId`, its checks before storage is touched and again under
 * the layer's lock, the job it records, and the layer's file list. The load
 * itself runs on the worker; its rows are written here by hand.
 */
import { randomUUID } from "node:crypto";
import { Hono } from "hono";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { CurrentUser } from "../auth/guard.js";
import { createDb, type Db } from "../db/client.js";
import { setupDatabase } from "../db/setup.js";
import { createJobService } from "../jobs/service.js";
import { createLayerRegistry } from "../registry/layers.js";
import { allStartingStyles } from "../registry/starting-styles.js";
import { apiRoutes } from "../routes/api.js";
import { unusedService } from "../testing/catalog.js";
import {
  type FakeQueue,
  type FakeStorage,
  fakeQueue,
  fakeStorage,
  runOf,
} from "../testing/fakes.js";
import { expectDocumented } from "../testing/openapi.js";
import { addPerson } from "../testing/people.js";
import { adminUrl, createTestDatabase, type TestDatabase } from "../testing/pg.js";
import { createTileTokenService } from "../tiles/token.js";
import { createUploadService } from "./service.js";

const APP = "http://localhost:5173";
const MiB = 1024 * 1024;

// biome-ignore lint/suspicious/noExplicitAny: response bodies are checked field by field.
const json = async (res: Response): Promise<any> => res.json();

describe.skipIf(!adminUrl)("re-ingest (integration, D-116)", () => {
  let testDb: TestDatabase;
  let db: Db;
  let app: Hono;
  let queue: FakeQueue;
  let storage: FakeStorage;
  const users: Record<string, CurrentUser> = {};
  let vectorId: string;
  let rasterId: string;
  let tableId: string;
  let n = 0;

  const sql = (text: string, params?: unknown[]) => testDb.query("superuser", text, params);
  const api = (method: string, url: string, body?: unknown, who = "ada") =>
    app.request(`/api${url}`, {
      method,
      headers: { "x-test-user": who, "content-type": "application/json", origin: APP },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
  const error = async (res: Response) => `${res.status} ${(await json(res)).error}`;

  /** Creates an upload and, unless multipart, puts its file in storage; returns its id. */
  async function upload(filename: string, size = 10): Promise<string> {
    const res = await api("POST", "/uploads", { filename, size, contentType: "" });
    expect(res.status).toBe(201);
    const id: string = (await json(res)).upload.id;
    if (size <= 64 * MiB) storage.objects.set(await keyOf(id), size);
    return id;
  }
  const keyOf = async (id: string): Promise<string> =>
    (await sql("select storage_key from karta.uploads where id = $1", [id])).rows[0].storage_key;
  const uploadRow = async (id: string) =>
    (await sql("select status::text, multipart_upload_id from karta.uploads where id = $1", [id]))
      .rows[0];
  const payloadOf = async (jobId: string) =>
    (await sql("select payload from karta.jobs where id = $1", [jobId])).rows[0].payload;
  /** A finished upload row, as an earlier load leaves it. */
  async function doneUpload(filename: string, size = 100): Promise<string> {
    const { rows } = await sql(
      `insert into karta.uploads (storage_key, filename, size, content_type, status)
       values ($1, $2, $3, 'application/octet-stream', 'done') returning id`,
      [`uploads/${randomUUID()}/${filename}`, filename, size],
    );
    return rows[0].id;
  }
  /** An upload layer from a new table, as vector_ingest registers it (D-049). */
  async function vectorLayer(title: string, uploadId: string | null): Promise<string> {
    const table = `t_${++n}_${randomUUID().slice(0, 4)}`;
    await testDb.query(
      "karta_worker",
      `create table karta_data.${table} (karta_fid bigint primary key, name text,
         geom geometry(MultiPolygon, 4326));
       grant select on karta_data.${table} to karta_app`,
    );
    const { rows } = await testDb.query(
      "karta_worker",
      `select karta.register_layer('upload', 'karta_data', $1, 'geom', null, $2, $3::jsonb, $4) as id`,
      [table, title, JSON.stringify(allStartingStyles()), uploadId],
    );
    return rows[0].id;
  }
  async function rasterLayer(uploadId: string): Promise<string> {
    const id = randomUUID();
    await testDb.query(
      "karta_worker",
      `insert into karta.layers (id, slug, kind, source_type, upload_id, title, visibility, mode)
       values ($1, $2, 'raster', 'upload', $3, 'DEM', 'private', 'live')`,
      [id, `dem-${++n}`, uploadId],
    );
    return id;
  }
  /** A succeeded ingest or build job, as the worker leaves it. */
  async function succeeded(
    type: "vector_ingest" | "raster_build",
    payload: Record<string, unknown>,
    layerId: string | null,
    finishedAt: string,
    result: unknown = null,
    status = "succeeded",
  ): Promise<string> {
    const id = randomUUID();
    await sql(
      `insert into karta.jobs (id, type, status, payload, layer_id, upload_id, result, finished_at)
       values ($1, $2, $3::karta.job_status, $4, $5, $6, $7, $8)`,
      [
        id,
        type,
        status,
        JSON.stringify({ job_id: id, ...payload }),
        layerId,
        payload.upload_id ?? null,
        result === null ? null : JSON.stringify(result),
        finishedAt,
      ],
    );
    return id;
  }

  beforeAll(async () => {
    testDb = await createTestDatabase();
    await setupDatabase({
      migrationDatabaseUrl: testDb.urlFor("karta_owner"),
      dataSchema: "karta_data",
    });
    users.ada = await addPerson(testDb, "Ada", "admin");
    users.vic = await addPerson(testDb, "Vic", "viewer");
    db = createDb(testDb.urlFor("karta_app"), "5s");
    queue = fakeQueue();
    storage = fakeStorage();
    const jobs = createJobService(db, queue);
    const registry = createLayerRegistry(db, { dataSchema: "karta_data", jobs });
    app = new Hono();
    app.route(
      "/api",
      apiRoutes({
        authHandler: async () => new Response(null),
        resolveUser: async (h) => users[h.get("x-test-user") ?? "ada"] ?? null,
        publicAppUrl: APP,
        registry,
        uploads: createUploadService(db, storage, jobs, { maxBytes: 1024 * MiB }),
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

    vectorId = await vectorLayer("Parcels", await doneUpload("parcels.gpkg"));
    rasterId = await rasterLayer(await doneUpload("dem.tif"));
    await sql(
      `create table public.roads (id int primary key, geom geometry(LineString, 4326));
       grant select on public.roads to karta_app`,
    );
    const registered = await api("POST", "/layers", { schema: "public", table: "roads" });
    expect(registered.status).toBe(201);
    tableId = (await json(registered)).layer.id;
  });

  afterAll(async () => {
    await db?.$client.end();
    await testDb?.drop();
  });

  beforeEach(async () => {
    queue.added.length = 0;
    // No replace of the shared layers is left queued by an earlier test.
    await sql(
      "update karta.jobs set status = 'failed' where status in ('queued', 'running') and layer_id = any($1)",
      [[vectorId, rasterId]],
    );
  });

  it("records a vector_ingest with the layer, and only the fields given", async () => {
    const first = await upload("parcels 2027.gpkg");
    const res = await api("POST", `/uploads/${first}/complete`, { replaceLayerId: vectorId });
    expect(res.status).toBe(200);
    const body = await json(res);
    expectDocumented("completeUpload", 200, body);
    expect(body.upload.status).toBe("uploaded");
    expect(body.job).toMatchObject({
      type: "vector_ingest",
      status: "queued",
      uploadId: first,
      layerId: vectorId,
    });
    const payload = { job_id: body.job.id, upload_id: first, layer_id: vectorId };
    expect(await payloadOf(body.job.id)).toEqual(payload);
    expect(queue.added).toMatchObject([{ task: "vector_ingest", input: payload, runId: runOf(1) }]);
    expect(queue.added[0]?.input).toEqual(payload);

    // One replace per layer at a time; the second upload stays pending.
    const second = await upload("parcels.zip");
    expect(
      await error(
        await api("POST", `/uploads/${second}/complete`, {
          replaceLayerId: vectorId,
          sourceTable: "Parcels",
          allowDroppedColumns: true,
        }),
      ),
    ).toBe("409 replace_active");
    expect((await uploadRow(second)).status).toBe("pending");

    await sql("update karta.jobs set status = 'succeeded' where id = $1", [body.job.id]);
    const again = await json(
      await api("POST", `/uploads/${second}/complete`, {
        replaceLayerId: vectorId,
        sourceTable: "Parcels",
        allowDroppedColumns: true,
      }),
    );
    expect(await payloadOf(again.job.id)).toEqual({
      job_id: again.job.id,
      upload_id: second,
      layer_id: vectorId,
      source_table: "Parcels",
      allow_dropped_columns: true,
    });
    await sql("update karta.jobs set status = 'failed' where id = $1", [again.job.id]);

    // false is the default: not sent to the worker.
    const third = await upload("parcels.fgb");
    const plain = await json(
      await api("POST", `/uploads/${third}/complete`, {
        replaceLayerId: vectorId,
        allowDroppedColumns: false,
      }),
    );
    expect(await payloadOf(plain.job.id)).toEqual({
      job_id: plain.job.id,
      upload_id: third,
      layer_id: vectorId,
    });
  });

  it("records a raster_build with the new upload and the layer", async () => {
    const id = await upload("dem 2027.tif");
    const body = await json(
      await api("POST", `/uploads/${id}/complete`, { replaceLayerId: rasterId }),
    );
    expect(body.job).toMatchObject({ type: "raster_build", uploadId: id, layerId: rasterId });
    const payload = { job_id: body.job.id, upload_id: id, layer_id: rasterId };
    expect(await payloadOf(body.job.id)).toEqual(payload);
    expect(queue.added.at(-1)).toMatchObject({ task: "raster_build", input: payload });

    // A reprocess counts as a build of the layer too, and the other way round.
    const other = await upload("dem.zip");
    expect(
      await error(
        await api("POST", `/uploads/${other}/complete`, {
          replaceLayerId: rasterId,
          kind: "raster",
        }),
      ),
    ).toBe("409 replace_active");
  });

  it("refuses a replace before storage is touched, the upload still pending", async () => {
    const complete = async (filename: string, body: Record<string, unknown>) => {
      // Multipart: a refusal must come before the parts are put together.
      const id = await upload(filename, 70 * MiB);
      const parts = Array.from({ length: 5 }, (_, i) => ({ partNumber: i + 1, etag: "e" }));
      const answer = await error(await api("POST", `/uploads/${id}/complete`, { parts, ...body }));
      expect(await uploadRow(id)).toMatchObject({
        status: "pending",
        multipart_upload_id: expect.any(String),
      });
      return answer;
    };
    expect(await complete("a.gpkg", { replaceLayerId: randomUUID() })).toBe("422 layer_not_found");
    expect(await complete("a.gpkg", { replaceLayerId: tableId })).toBe("409 layer_not_replaceable");
    expect(await complete("a.tif", { replaceLayerId: vectorId })).toBe("400 kind_mismatch");
    expect(await complete("a.zip", { replaceLayerId: vectorId, kind: "raster" })).toBe(
      "400 kind_mismatch",
    );
    expect(await complete("a.gpkg", { replaceLayerId: rasterId })).toBe("400 kind_mismatch");
    expect(await complete("a.tif", { replaceLayerId: rasterId, sourceTable: "x" })).toBe(
      "400 invalid_body",
    );
    expect(await complete("a.tif", { replaceLayerId: rasterId, allowDroppedColumns: true })).toBe(
      "400 invalid_body",
    );
    expect(await complete("a.gpkg", { sourceTable: "x" })).toBe("400 invalid_body");
    expect(storage.completed).toEqual([]);
    expect(queue.added).toEqual([]);

    const msg = await json(
      await api("POST", `/uploads/${await upload("b.tif")}/complete`, {
        replaceLayerId: vectorId,
      }),
    );
    expect(msg.message).toBe(
      "This layer holds vector data, and the file is a raster. Choose another file, or upload this one as a new layer.",
    );
    const id = await upload("c.gpkg");
    expect(
      (await api("POST", `/uploads/${id}/complete`, { replaceLayerId: vectorId }, "vic")).status,
    ).toBe(403);
  });

  it("refuses a replace when the upload starts, before the file is sent", async () => {
    const start = (filename: string, body: Record<string, unknown>) =>
      api("POST", "/uploads", { filename, size: 70 * MiB, contentType: "", ...body });
    const count = async () => (await sql("select count(*)::int as n from karta.uploads")).rows[0].n;
    const before = await count();
    const open = storage.multipart.size;
    expect(await error(await start("a.gpkg", { replaceLayerId: randomUUID() }))).toBe(
      "422 layer_not_found",
    );
    expect(await error(await start("a.gpkg", { replaceLayerId: tableId }))).toBe(
      "409 layer_not_replaceable",
    );
    expect(await error(await start("a.tif", { replaceLayerId: vectorId }))).toBe(
      "400 kind_mismatch",
    );
    expect(await error(await start("a.gpkg", { replaceLayerId: rasterId }))).toBe(
      "400 kind_mismatch",
    );
    expect(await error(await start("a.gpkg", { replaceLayerId: "x" }))).toBe("400 invalid_body");
    expect(await error(await start("a.gpkg", { dropAttachments: true }))).toBe("400 invalid_body");
    expect(
      await error(await start("a.tif", { replaceLayerId: rasterId, dropAttachments: true })),
    ).toBe("400 invalid_body");

    expect(await count()).toBe(before);
    expect(storage.multipart.size).toBe(open);

    // A replace that runs: the person learns it now, not after the file went.
    const first = await upload("parcels 2028.gpkg");
    const running = await json(
      await api("POST", `/uploads/${first}/complete`, { replaceLayerId: vectorId }),
    );
    expect(running.job.status).toBe("queued");
    const refused = await start("b.gpkg", { replaceLayerId: vectorId });
    expect(refused.status).toBe(409);
    expect(await json(refused)).toMatchObject({
      error: "replace_active",
      message: "Data for this layer is already being replaced or built. Wait until it ends.",
    });
    // Nothing was recorded, and storage wasn't asked for anything.
    expect(await count()).toBe(before + 1);
    expect(storage.multipart.size).toBe(open);

    // What a .zip holds is said at /complete only: it starts for either kind.
    const zip = await start("a.zip", { replaceLayerId: rasterId });
    expect(zip.status).toBe(201);
    expectDocumented("createUpload", 201, await json(zip));

    // Once the other replace ended it starts. The check promises nothing:
    // /complete asks again, and finds what began in between.
    await sql("update karta.jobs set status = 'succeeded' where id = $1", [running.job.id]);
    const ok = await start("b.gpkg", { replaceLayerId: vectorId, size: 10 });
    expect(ok.status).toBe(201);
    const id: string = (await json(ok)).upload.id;
    storage.objects.set(await keyOf(id), 10);
    await sql("update karta.jobs set status = 'running' where id = $1", [running.job.id]);
    expect(
      await error(await api("POST", `/uploads/${id}/complete`, { replaceLayerId: vectorId })),
    ).toBe("409 replace_active");
    expect((await uploadRow(id)).status).toBe("pending");
  });

  it("checks again under the layer's lock, and keeps the upload completable", async () => {
    const id = await upload("late.gpkg", 70 * MiB);
    storage.completedSize = 70 * MiB;
    const parts = Array.from({ length: 5 }, (_, i) => ({ partNumber: i + 1, etag: "e" }));
    const holder = new pg.Client({ connectionString: testDb.urlFor("superuser") });
    await holder.connect();
    try {
      await holder.query("begin");
      await holder.query("select 1 from karta.layers where id = $1 for update", [vectorId]);
      // The first check passes; the recording transaction then waits for the lock.
      const pending = api("POST", `/uploads/${id}/complete`, { parts, replaceLayerId: vectorId });
      for (let i = 0; ; i++) {
        const { rows } = await holder.query(
          `select count(*)::int as n from pg_stat_activity
            where datname = current_database() and wait_event_type = 'Lock'`,
        );
        if (rows[0].n > 0) break;
        if (i > 200) throw new Error("complete never waited for the layer's lock");
        await new Promise((r) => setTimeout(r, 25));
      }
      // Meanwhile another replace of the layer was recorded.
      await holder.query(
        `insert into karta.jobs (type, status, payload, layer_id)
         values ('vector_ingest', 'queued', '{}', $1)`,
        [vectorId],
      );
      await holder.query("commit");
      expect(await error(await pending)).toBe("409 replace_active");
    } finally {
      await holder.end();
    }
    expect(storage.completed).toHaveLength(1);
    // The parts are put together, so the upload is now a single stored file.
    expect(await uploadRow(id)).toEqual({ status: "pending", multipart_upload_id: null });
    expect(queue.added).toEqual([]);

    await sql("update karta.jobs set status = 'failed' where layer_id = $1", [vectorId]);
    const done = await api("POST", `/uploads/${id}/complete`, { replaceLayerId: vectorId });
    expect(done.status).toBe(200);
    expect((await json(done)).job.layerId).toBe(vectorId);
    storage.completedSize = undefined;
  });

  it("serialises two replaces of one layer: one job is recorded", async () => {
    const [a, b] = [await upload("a.geojson"), await upload("b.geojson")];
    const answers = await Promise.all(
      [a, b].map((id) => api("POST", `/uploads/${id}/complete`, { replaceLayerId: vectorId })),
    );
    expect(answers.map((r) => r.status).sort()).toEqual([200, 409]);
    const { rows } = await sql(
      "select count(*)::int as n from karta.jobs where layer_id = $1 and status = 'queued'",
      [vectorId],
    );
    expect(rows[0].n).toBe(1);
  });

  it("sends a CSV's coordinate system to the worker, checked before storage is touched (D-119)", async () => {
    // A new CSV: source_srid only when chosen.
    const plain = await upload("stations.csv");
    const first = await json(await api("POST", `/uploads/${plain}/complete`, {}));
    expect(await payloadOf(first.job.id)).toEqual({ job_id: first.job.id, upload_id: plain });
    const projected = await upload("Stations UTM.CSV");
    const res = await api("POST", `/uploads/${projected}/complete`, { sourceSrid: 32748 });
    expect(res.status).toBe(200);
    const body = await json(res);
    expectDocumented("completeUpload", 200, body);
    expect(await payloadOf(body.job.id)).toEqual({
      job_id: body.job.id,
      upload_id: projected,
      source_srid: 32748,
    });
    expect(queue.added.at(-1)).toMatchObject({
      task: "vector_ingest",
      input: { upload_id: projected, source_srid: 32748 },
    });

    // A CSV replacing a CSV-made layer.
    const csvLayer = await vectorLayer("Stations", await doneUpload("stations.csv"));
    const again = await upload("stations 2027.csv");
    const replaced = await json(
      await api("POST", `/uploads/${again}/complete`, {
        replaceLayerId: csvLayer,
        sourceSrid: 3857,
      }),
    );
    expect(await payloadOf(replaced.job.id)).toEqual({
      job_id: replaced.job.id,
      upload_id: again,
      layer_id: csvLayer,
      source_srid: 3857,
    });

    // Refusals leave the multipart upload pending and storage untouched.
    const completedBefore = storage.completed.length;
    const enqueuedBefore = queue.added.length;
    const refused = async (filename: string, body: Record<string, unknown>) => {
      const id = await upload(filename, 70 * MiB);
      const parts = Array.from({ length: 5 }, (_, i) => ({ partNumber: i + 1, etag: "e" }));
      const answer = await api("POST", `/uploads/${id}/complete`, { parts, ...body });
      expect(await uploadRow(id)).toMatchObject({
        status: "pending",
        multipart_upload_id: expect.any(String),
      });
      return { status: answer.status, ...(await json(answer)) };
    };
    for (const name of ["a.kml", "a.KMZ", "a.tif"]) {
      expect(await refused(name, { sourceSrid: 4326 }), name).toEqual({
        status: 400,
        error: "invalid_body",
        message:
          "A coordinate system can be chosen only for a file with vector data, and not for KML or KMZ.",
      });
    }
    expect(await refused("a.zip", { kind: "raster", sourceSrid: 4326 })).toMatchObject({
      status: 400,
    });
    expect(await refused("a.csv", { sourceSrid: 999_999 })).toEqual({
      status: 422,
      error: "srid_not_found",
      message:
        "Karta knows no coordinate system with the number 999999. Look up its EPSG code, for example on epsg.io.",
    });
    expect(await refused("a.csv", { sourceSrid: 999_999, replaceLayerId: csvLayer })).toMatchObject(
      { status: 422, error: "srid_not_found" },
    );
    expect(storage.completed).toHaveLength(completedBefore);
    expect(queue.added).toHaveLength(enqueuedBefore);
  });

  it("takes a coordinate system for every vector file but KML (D-281)", async () => {
    for (const name of ["a.gpkg", "a.geojson", "a.json", "a.fgb", "a.zip"]) {
      const id = await upload(name);
      const done = await api("POST", `/uploads/${id}/complete`, { sourceSrid: 32748 });
      expect(done.status, name).toBe(200);
      expect((await payloadOf((await json(done)).job.id)).source_srid, name).toBe(32748);
    }
  });

  it("retries a load in a chosen coordinate system, which then stays (D-281)", async () => {
    const id = await upload("roads.zip");
    const { job } = await json(await api("POST", `/uploads/${id}/complete`, {}));
    const fail = () =>
      sql(
        `update karta.jobs set status = 'failed', error = 'Which one?',
           result = '{"problem": "coordinate_system"}' where id = $1`,
        [job.id],
      );
    const retry = (body?: unknown) => api("POST", `/jobs/${job.id}/retry`, body);
    await fail();
    expect((await json(await api("GET", `/jobs/${job.id}`))).job.result).toEqual({
      problem: "coordinate_system",
    });

    // Refused: nothing changes.
    const queued = queue.added.length;
    expect(await error(await retry({ sourceSrid: 999_999 }))).toBe("422 srid_not_found");
    for (const body of [{ sourceSrid: 0 }, { sourceSrid: null }, { srid: 32748 }, [], "x"]) {
      expect(await error(await retry(body)), JSON.stringify(body)).toBe("400 invalid_body");
    }
    expect(queue.added).toHaveLength(queued);
    expect(await payloadOf(job.id)).toEqual({ job_id: job.id, upload_id: id });

    const chosen = { job_id: job.id, upload_id: id, source_srid: 32748 };
    const done = await retry({ sourceSrid: 32748 });
    expect(done.status).toBe(200);
    const body = await json(done);
    expectDocumented("retryJob", 200, body);
    expect(body.job).toMatchObject({ status: "queued", error: null, result: null });
    expect(await payloadOf(job.id)).toEqual(chosen);
    expect(queue.added.at(-1)).toMatchObject({ task: "vector_ingest", input: chosen });

    for (const again of [undefined, {}]) {
      await fail();
      expect((await retry(again)).status).toBe(200);
      expect(await payloadOf(job.id)).toEqual(chosen);
    }
    await fail();
    expect((await retry({ sourceSrid: 3857 })).status).toBe(200);
    expect(await payloadOf(job.id)).toEqual({ ...chosen, source_srid: 3857 });
  });

  it("refuses a coordinate system when it retries another kind of job or file (D-281)", async () => {
    const failed = async (type: "vector_ingest" | "raster_build", filename: string) =>
      succeeded(
        type,
        { upload_id: await doneUpload(filename) },
        null,
        "2027-01-01",
        null,
        "failed",
      );
    for (const job of [
      await failed("raster_build", "a.tif"),
      await failed("vector_ingest", "a.kml"),
    ]) {
      const path = `/jobs/${job}/retry`;
      expect(await error(await api("POST", path, { sourceSrid: 32748 }))).toBe("400 invalid_body");
      expect((await api("POST", path, {})).status).toBe(200);
    }
  });

  describe("GET /api/layers/:id/files", () => {
    it("lists a vector layer's loads: a multi-table first load, then replaces", async () => {
      const u1 = await doneUpload("parcels-and-roads.gpkg", 1234);
      const u2 = await doneUpload("parcels-2027.gpkg", 2345);
      const first = await vectorLayer("Roads part", u1);
      const layer = await vectorLayer("Parcels part", u2);
      // The first load made two layers; only the first is its layer_id.
      const load = await succeeded(
        "vector_ingest",
        { upload_id: u1 },
        first,
        "2026-01-01T00:00:00Z",
        { layer_ids: [first, layer], tables: ["a", "b"] },
      );
      await succeeded(
        "vector_ingest",
        { upload_id: u2, layer_id: layer },
        layer,
        "2026-02-01T00:00:00Z",
        null,
        "failed",
      );
      const replace = await succeeded(
        "vector_ingest",
        { upload_id: u2, layer_id: layer, source_table: "parcels" },
        layer,
        "2026-03-01T00:00:00Z",
        { layer_ids: [layer] },
      );
      // Another layer's replace is not listed.
      await succeeded(
        "vector_ingest",
        { upload_id: u2, layer_id: first },
        first,
        "2026-04-01T00:00:00Z",
      );

      const res = await api("GET", `/layers/${layer}/files`);
      expect(res.status).toBe(200);
      const body = await json(res);
      expectDocumented("listLayerFiles", 200, body);
      expect(body.files).toEqual([
        {
          jobId: replace,
          type: "vector_ingest",
          action: "replace",
          uploadId: u2,
          filename: "parcels-2027.gpkg",
          size: 2345,
          finishedAt: "2026-03-01T00:00:00.000Z",
          current: true,
        },
        {
          jobId: load,
          type: "vector_ingest",
          action: "load",
          uploadId: u1,
          filename: "parcels-and-roads.gpkg",
          size: 1234,
          finishedAt: "2026-01-01T00:00:00.000Z",
          current: false,
        },
      ]);

      // A deleted upload keeps its entry, without name and size.
      await sql("delete from karta.uploads where id = $1", [u1]);
      const after = await json(await api("GET", `/layers/${layer}/files`));
      expect(after.files[1]).toMatchObject({ uploadId: u1, filename: null, size: null });
    });

    it("tells a raster's replaces from its reprocesses", async () => {
      const u3 = await doneUpload("dem.tif");
      const u4 = await doneUpload("dem-2027.tif");
      const layer = await rasterLayer(u4);
      const settings = { kind: "data", elevation: true };
      const ids = [
        await succeeded("raster_build", { upload_id: u3 }, layer, "2026-01-01T00:00:00Z"),
        await succeeded(
          "raster_build",
          { upload_id: u3, layer_id: layer, settings },
          layer,
          "2026-02-01T00:00:00Z",
        ),
        await succeeded(
          "raster_build",
          { upload_id: u4, layer_id: layer },
          layer,
          "2026-03-01T00:00:00Z",
        ),
        await succeeded(
          "raster_build",
          { upload_id: u4, layer_id: layer, settings },
          layer,
          "2026-04-01T00:00:00Z",
        ),
      ];
      const body = await json(await api("GET", `/layers/${layer}/files`));
      expectDocumented("listLayerFiles", 200, body);
      expect(
        body.files.map((f: { jobId: string; action: string; current: boolean }) => [
          f.jobId,
          f.action,
          f.current,
        ]),
      ).toEqual([
        [ids[3], "reprocess", true],
        [ids[2], "replace", false],
        [ids[1], "reprocess", false],
        [ids[0], "load", false],
      ]);
    });

    it("is for who manages it, answers 404 for no layer, and nothing for a registered table", async () => {
      expect((await api("GET", `/layers/${vectorId}/files`, undefined, "vic")).status).toBe(404);
      expect(await error(await api("GET", `/layers/${randomUUID()}/files`))).toBe(
        "404 layer_not_found",
      );
      expect(await error(await api("GET", "/layers/nope/files"))).toBe("404 layer_not_found");
      const body = await json(await api("GET", `/layers/${tableId}/files`));
      expectDocumented("listLayerFiles", 200, body);
      expect(body).toEqual({ files: [] });
    });
  });

  it("refuses to retry a replace while another load or build of the layer is active", async () => {
    const failed = await succeeded(
      "vector_ingest",
      { upload_id: await doneUpload("old.gpkg"), layer_id: vectorId },
      vectorId,
      "2027-01-01T00:00:00Z",
      null,
      "failed",
    );
    const active = await succeeded(
      "vector_ingest",
      { upload_id: await doneUpload("new.gpkg"), layer_id: vectorId },
      vectorId,
      "2027-01-02T00:00:00Z",
      null,
      "queued",
    );
    expect(await error(await api("POST", `/jobs/${failed}/retry`))).toBe("409 replace_active");
    await sql("update karta.jobs set status = 'succeeded' where id = $1", [active]);
    const retried = await api("POST", `/jobs/${failed}/retry`);
    expect(retried.status).toBe(200);
    expect((await json(retried)).job.status).toBe("queued");
  });
});
