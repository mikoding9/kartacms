import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { CurrentUser } from "../auth/guard.js";
import { createDb, type Db } from "../db/client.js";
import * as schema from "../db/schema.js";
import { setupDatabase } from "../db/setup.js";
import { ApiError } from "../errors.js";
import { createJobService, type JobService } from "../jobs/service.js";
import { createLayerRegistry, type LayerRegistry } from "../registry/layers.js";
import { allStartingStyles } from "../registry/starting-styles.js";
import { jobRoutes } from "../routes/jobs.js";
import { uploadRoutes } from "../routes/uploads.js";
import { asUser } from "../testing/as-user.js";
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
import { createUploadService, type UploadService } from "./service.js";

const MiB = 1024 * 1024;

async function apiError(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (e) {
    if (e instanceof ApiError) return `${e.status} ${e.code}`;
    throw e;
  }
  return "no error";
}

describe.skipIf(!adminUrl)("uploads and upload-layer delete (integration)", () => {
  let testDb: TestDatabase;
  let db: Db;
  let queue: FakeQueue;
  let storage: FakeStorage;
  let jobs: JobService;
  let uploads: UploadService;
  let registry: LayerRegistry;
  let admin: CurrentUser;

  const row = async (id: string) =>
    (await testDb.query("karta_app", "select * from karta.uploads where id = $1", [id])).rows[0];

  beforeAll(async () => {
    testDb = await createTestDatabase();
    await setupDatabase({
      migrationDatabaseUrl: testDb.urlFor("karta_owner"),
      dataSchema: "karta_data",
    });
    db = createDb(testDb.urlFor("karta_app"), "5s");
    admin = await addPerson(testDb, "Boss", "admin");
  });

  afterAll(async () => {
    await db?.$client.end();
    await testDb?.drop();
  });

  beforeEach(() => {
    queue = fakeQueue();
    storage = fakeStorage();
    jobs = createJobService(db, queue);
    uploads = createUploadService(db, storage, jobs, { maxBytes: 2 * 1024 * MiB });
    registry = createLayerRegistry(db, { dataSchema: "karta_data", jobs });
  });

  it("signs one PUT for a small file, then completes it and starts the ingest", async () => {
    const created = await uploads.create(
      { filename: "My Rivers (final).GPKG", size: 1234, contentType: "" },
      admin,
    );
    if (created.method !== "single") throw new Error("expected a single PUT");
    const { upload } = created;
    expect(upload).toMatchObject({
      filename: "My Rivers (final).GPKG",
      size: 1234,
      contentType: "application/octet-stream",
      status: "pending",
      uploadedBy: { id: admin.id, name: null },
      team: null,
    });
    expect(upload).not.toHaveProperty("storageKey");
    expect(created.headers).toEqual({ "Content-Type": "application/octet-stream" });
    const key = `uploads/${upload.id}/My_Rivers_final_.GPKG`;
    expect((await row(upload.id)).storage_key).toBe(key);
    expect(storage.presigned).toEqual([
      {
        kind: "put",
        key,
        options: { expiresIn: 3600, contentType: "application/octet-stream", size: 1234 },
      },
    ]);

    // Nothing stored yet, then the wrong size: the upload stays pending.
    expect(await apiError(uploads.complete(upload.id, undefined, admin))).toBe(
      "409 upload_incomplete",
    );
    storage.objects.set(key, 1000);
    expect(await apiError(uploads.complete(upload.id, undefined, admin))).toBe(
      "409 upload_incomplete",
    );
    expect((await row(upload.id)).status).toBe("pending");
    // The wrong one doesn't stay (D-196).
    expect(storage.objects.has(key)).toBe(false);

    storage.objects.set(key, 1234);
    const done = await uploads.complete(upload.id, undefined, admin);
    expect(done.upload.status).toBe("uploaded");
    expect(done.job).toMatchObject({
      type: "vector_ingest",
      status: "queued",
      uploadId: upload.id,
    });
    expect(queue.added).toMatchObject([
      {
        task: "vector_ingest",
        input: { job_id: done.job.id, upload_id: upload.id },
        runId: runOf(1),
        // Whose share of the worker it takes (D-223).
        person: admin.id,
      },
    ]);
    expect(await apiError(uploads.complete(upload.id, undefined, admin))).toBe(
      "409 upload_not_pending",
    );
    expect(await apiError(uploads.abort(upload.id, admin))).toBe("409 upload_not_pending");

    const detail = await uploads.get(upload.id, admin);
    expect(detail.jobs.map((j) => j.id)).toEqual([done.job.id]);
    expect(detail.layers).toEqual([]);
    expect((await uploads.list({}, admin)).uploads[0]?.id).toBe(upload.id);
  });

  it("uses multipart above 64 MiB: signs parts, checks them, completes", async () => {
    const size = 100 * MiB;
    const created = await uploads.create(
      { filename: "big.fgb", size, contentType: "application/octet-stream" },
      admin,
    );
    if (created.method !== "multipart") throw new Error("expected multipart");
    expect(created).toMatchObject({ partSize: 16 * MiB, partCount: 7 });
    const id = created.upload.id;
    const mpId = (await row(id)).multipart_upload_id;
    expect(storage.multipart.get(mpId)).toBe(`uploads/${id}/big.fgb`);

    const parts = await uploads.signParts(id, [1, 2, 2], admin);
    expect(parts.map((p) => p.partNumber)).toEqual([1, 2]);
    expect(
      storage.presigned.every((p) => (p.options as { expiresIn: number }).expiresIn === 3600),
    ).toBe(true);
    expect(await apiError(uploads.signParts(id, [8], admin))).toBe("400 invalid_part_number");
    // Each address takes a part of its size only; the last part has the rest (D-196).
    await uploads.signParts(id, [7], admin);
    expect(storage.presigned.map((p) => (p.options as { size: number }).size)).toEqual([
      16 * MiB,
      16 * MiB,
      4 * MiB,
    ]);

    const all = Array.from({ length: 7 }, (_, i) => ({ partNumber: i + 1, etag: `"e${i}"` }));
    expect(await apiError(uploads.complete(id, undefined, admin))).toBe("409 upload_incomplete");
    expect(await apiError(uploads.complete(id, all.slice(1), admin))).toBe("409 upload_incomplete");
    expect(
      await apiError(uploads.complete(id, [...all, { partNumber: 8, etag: "x" }], admin)),
    ).toBe("409 upload_incomplete");
    expect(
      await apiError(
        uploads.complete(id, [{ partNumber: 1, etag: "bad" }, ...all.slice(1)], admin),
      ),
    ).toBe("409 upload_incomplete");
    expect((await row(id)).status).toBe("pending");

    storage.completedSize = size;
    const done = await uploads.complete(id, all, admin);
    expect(done.upload.status).toBe("uploaded");
    expect((await row(id)).multipart_upload_id).toBeNull();
    expect(storage.completed[0]?.parts).toHaveLength(7);
  });

  it("goes on with an upload whose parts storage has joined already", async () => {
    const size = 70 * MiB;
    const created = await uploads.create(
      { filename: "joined.fgb", size, contentType: "application/octet-stream" },
      admin,
    );
    const id = created.upload.id;
    const parts = Array.from({ length: 5 }, (_, i) => ({ partNumber: i + 1, etag: "e" }));
    // The parts are gone from storage; the server went away before it could say so here.
    storage.multipart.delete((await row(id)).multipart_upload_id);
    // Another size is not this file.
    storage.objects.set(`uploads/${id}/joined.fgb`, 1);
    expect(await apiError(uploads.complete(id, parts, admin))).toBe("409 upload_incomplete");
    storage.objects.set(`uploads/${id}/joined.fgb`, size);
    expect((await uploads.complete(id, parts, admin)).upload.status).toBe("uploaded");
    expect((await row(id)).multipart_upload_id).toBeNull();
  });

  it("fails a multipart upload whose completed size differs from the declared one", async () => {
    const created = await uploads.create(
      { filename: "big.zip", size: 70 * MiB, contentType: "application/zip" },
      admin,
    );
    const id = created.upload.id;
    storage.completedSize = 1;
    const parts = Array.from({ length: 5 }, (_, i) => ({ partNumber: i + 1, etag: "e" }));
    expect(await apiError(uploads.complete(id, parts, admin))).toBe("409 upload_incomplete");
    expect(await row(id)).toMatchObject({ status: "failed", multipart_upload_id: null });
    expect(storage.objects.size).toBe(0);
    expect(queue.added).toEqual([]);
  });

  it("pages, sorts and searches uploads by filename, % and _ literal (D-143)", async () => {
    const made: string[] = [];
    for (const [filename, size] of [
      ["d143_b.geojson", 300],
      ["d143-a.geojson", 100],
      ["d143%c.geojson", 200],
    ] as const) {
      const created = await uploads.create({ filename, size, contentType: "" }, admin);
      made.push(created.upload.id);
    }
    const [underscore, dash, percent] = made;
    const ids = async (filter: Parameters<UploadService["list"]>[0]) => {
      const page = await uploads.list(filter, admin);
      return { ids: page.uploads.map((u) => u.id), total: page.total };
    };
    expect(await ids({ q: "D143", sort: { field: "size", descending: false } })).toEqual({
      ids: [dash, percent, underscore],
      total: 3,
    });
    expect(await ids({ q: "d143", sort: { field: "size", descending: true }, limit: 2 })).toEqual({
      ids: [underscore, percent],
      total: 3,
    });
    expect(await ids({ q: "d143_" })).toEqual({ ids: [underscore], total: 1 });
    expect(await ids({ q: "d143%" })).toEqual({ ids: [percent], total: 1 });
    expect((await ids({ q: "d143", status: ["pending"] })).total).toBe(3);
    expect((await ids({ q: "d143", status: ["done", "failed"] })).total).toBe(0);
  });

  it("aborts single and multipart uploads", async () => {
    const single = await uploads.create({ filename: "a.json", size: 5, contentType: "" }, admin);
    const key = (await row(single.upload.id)).storage_key;
    storage.objects.set(key, 5);
    expect(await apiError(uploads.signParts(single.upload.id, [1], admin))).toBe(
      "409 upload_not_multipart",
    );
    expect((await uploads.abort(single.upload.id, admin)).status).toBe("aborted");
    expect(storage.objects.has(key)).toBe(false);
    expect(await apiError(uploads.abort(single.upload.id, admin))).toBe("409 upload_not_pending");
    expect(await apiError(uploads.signParts(single.upload.id, [1], admin))).toBe(
      "409 upload_not_pending",
    );

    const multi = await uploads.create(
      { filename: "b.gpkg", size: 65 * MiB, contentType: "" },
      admin,
    );
    const mpId = (await row(multi.upload.id)).multipart_upload_id;
    expect((await uploads.abort(multi.upload.id, admin)).status).toBe("aborted");
    expect(storage.aborted).toEqual([mpId]);
    expect(await row(multi.upload.id)).toMatchObject({ multipart_upload_id: null });
  });

  it("refuses files over the limit or of the wrong kind before anything is stored", async () => {
    const small = createUploadService(db, storage, jobs, { maxBytes: 100 });
    expect(
      await apiError(small.create({ filename: "a.gpkg", size: 101, contentType: "" }, admin)),
    ).toBe("413 file_too_large");
    expect(
      await apiError(small.create({ filename: "a.vrt", size: 1, contentType: "" }, admin)),
    ).toBe("415 unsupported_format");
    expect(
      await apiError(small.create({ filename: "a.gpkg", size: 0, contentType: "" }, admin)),
    ).toBe("400 empty_file");
    expect(storage.multipart.size).toBe(0);
    expect(await apiError(uploads.get("nope", admin))).toBe("404 upload_not_found");
  });

  it("records neither the arrival nor a job when the run can't be added, and can be done again", async () => {
    const created = await uploads.create(
      { filename: "a.geojson", size: 3, contentType: "" },
      admin,
    );
    storage.objects.set((await row(created.upload.id)).storage_key, 3);
    queue.failWith = new Error("no room");
    const complete = () => uploads.complete(created.upload.id, undefined, admin);
    await expect(complete()).rejects.toThrow("no room");
    expect((await row(created.upload.id)).status).toBe("pending");
    expect(await db.$count(schema.jobs, eq(schema.jobs.uploadId, created.upload.id))).toBe(0);
    queue.failWith = undefined;
    const done = await complete();
    expect([done.upload.status, done.job.status]).toEqual(["uploaded", "queued"]);
  });

  it("deletes an upload layer and starts the job that drops its table; registered tables stay", async () => {
    const [upload] = (
      await testDb.query(
        "karta_app",
        `insert into karta.uploads (storage_key, filename, size, content_type, status)
         values ('uploads/l/rivers.gpkg', 'rivers.gpkg', 10, 'application/octet-stream', 'done')
         returning id`,
      )
    ).rows;
    // What the worker does at the end of an ingest (D-049, D-058).
    await testDb.query(
      "karta_worker",
      `create table karta_data.rivers_ab12 (karta_fid bigint primary key,
         geom geometry(MultiLineString, 4326));
       grant select on karta_data.rivers_ab12 to karta_app`,
    );
    const [{ id: layerId }] = (
      await testDb.query(
        "karta_worker",
        `select karta.register_layer('upload', 'karta_data', 'rivers_ab12', 'geom', null,
           'Rivers', $1::jsonb, $2) as id`,
        [JSON.stringify(allStartingStyles()), upload.id],
      )
    ).rows;
    const layer = await registry.get(layerId);
    expect(layer).toMatchObject({ sourceType: "upload", uploadId: upload.id });

    await registry.remove(layerId, null);
    expect(await apiError(registry.get(layerId))).toBe("404 layer_not_found");
    const styles = await testDb.query(
      "karta_app",
      "select count(*)::int as n from karta.styles where layer_id = $1",
      [layerId],
    );
    expect(styles.rows[0].n).toBe(0);
    const {
      jobs: [job],
    } = await jobs.list({ type: ["drop_uploaded_table"] }, "system");
    expect(job).toMatchObject({ status: "queued", uploadId: upload.id, runId: runOf(1) });
    expect(queue.added).toMatchObject([
      {
        task: "drop_uploaded_table",
        input: { job_id: job?.id, table: "rivers_ab12" },
        runId: runOf(1),
      },
    ]);
    // karta-app never drops it: the worker does.
    const table = await testDb.query(
      "superuser",
      "select to_regclass('karta_data.rivers_ab12') as t",
    );
    expect(table.rows[0].t).not.toBeNull();

    // A registered user table: the layer goes, no job, the table is untouched (rule 1).
    await testDb.query(
      "superuser",
      `create table public.mine (id int primary key, geom geometry(Point, 4326));
       grant select on public.mine to karta_app`,
    );
    const mine = await registry.registerTable({ schema: "public", table: "mine" });
    await registry.remove(mine.id, null);
    expect(queue.added).toHaveLength(1);
    const still = await testDb.query("superuser", "select to_regclass('public.mine') as t");
    expect(still.rows[0].t).not.toBeNull();
  });

  it("answers the upload and job API as the reference describes (D-109)", async () => {
    const ada = await addPerson(testDb, "Ada", "admin");
    const api = asUser(ada, uploadRoutes(uploads), jobRoutes(jobs));
    expectDocumented("getUploadSettings", 200, (await api("/uploads/settings")).body);

    const single = await api("/uploads", "POST", {
      filename: "lakes.gpkg",
      size: 10,
      contentType: "application/geopackage+sqlite3",
    });
    expect(single.status).toBe(201);
    expectDocumented("createUpload", 201, single.body);
    const singleId = (single.body as { upload: { id: string } }).upload.id;

    const multi = await api("/uploads", "POST", {
      filename: "big.fgb",
      size: 100 * MiB,
      contentType: "",
    });
    expect(multi.status).toBe(201);
    expectDocumented("createUpload", 201, multi.body);
    const multiId = (multi.body as { upload: { id: string } }).upload.id;
    const parts = await api(`/uploads/${multiId}/parts`, "POST", { partNumbers: [1, 2] });
    expect(parts.status).toBe(200);
    expectDocumented("signUploadParts", 200, parts.body);
    const aborted = await api(`/uploads/${multiId}/abort`, "POST");
    expect(aborted.status).toBe(200);
    expectDocumented("abortUpload", 200, aborted.body);

    const { rows: keys } = await testDb.query(
      "superuser",
      "select storage_key from karta.uploads where id = $1",
      [singleId],
    );
    storage.objects.set(keys[0].storage_key, 10);
    const completed = await api(`/uploads/${singleId}/complete`, "POST");
    expect(completed.status).toBe(200);
    expectDocumented("completeUpload", 200, completed.body);
    const jobId = (completed.body as { job: { id: string } }).job.id;

    // A layer made from the upload, as the worker registers it.
    await testDb.query(
      "karta_worker",
      `create table karta_data.lakes_cd34 (karta_fid bigint primary key,
         geom geometry(MultiPolygon, 4326));
       grant select on karta_data.lakes_cd34 to karta_app`,
    );
    await testDb.query(
      "karta_worker",
      `select karta.register_layer('upload', 'karta_data', 'lakes_cd34', 'geom', null,
         'Lakes', $1::jsonb, $2)`,
      [JSON.stringify(allStartingStyles()), singleId],
    );
    const one = await api(`/uploads/${singleId}`);
    expect((one.body as { layers: unknown[] }).layers).toHaveLength(1);
    expectDocumented("getUpload", 200, one.body);
    expectDocumented("listUploads", 200, (await api("/uploads")).body);

    expectDocumented("listJobs", 200, (await api("/jobs?maintenance=true&limit=10")).body);
    expectDocumented("getJob", 200, (await api(`/jobs/${jobId}`)).body);
    const cancelled = await api(`/jobs/${jobId}/cancel`, "POST");
    expect(cancelled.status).toBe(200);
    expectDocumented("cancelJob", 200, cancelled.body);
    const retried = await api(`/jobs/${jobId}/retry`, "POST");
    expect(retried.status).toBe(200);
    expectDocumented("retryJob", 200, retried.body);
  });
});
