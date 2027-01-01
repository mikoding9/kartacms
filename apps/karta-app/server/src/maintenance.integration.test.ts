/**
 * Maintenance against PostgreSQL (D-155, D-156), with a fake queue and fake
 * storage: the advisory lock, lost jobs, abandoned uploads and deleting
 * uploads, and above all what happens when two of them meet.
 */
import { randomUUID } from "node:crypto";
import { Hono } from "hono";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createAuditService } from "./audit/service.js";
import { auditTrail } from "./audit/trail.js";
import type { AuthEnv, CurrentUser } from "./auth/guard.js";
import { createDb, type Db } from "./db/client.js";
import { setupDatabase } from "./db/setup.js";
import { ApiError } from "./errors.js";
import { createJobService, type JobService } from "./jobs/service.js";
import { advisoryLock, CLEANUP_LOCK_KEY } from "./maintenance.js";
import { createLayerRegistry, type LayerRegistry } from "./registry/layers.js";
import { allStartingStyles } from "./registry/starting-styles.js";
import { layerRoutes } from "./routes/layers.js";
import { uploadRoutes } from "./routes/uploads.js";
import { createStorage } from "./storage/storage.js";
import { asUser, testUser } from "./testing/as-user.js";
import { type FakeQueue, type FakeStorage, fakeQueue, fakeStorage } from "./testing/fakes.js";
import { expectDocumented } from "./testing/openapi.js";
import { addPerson } from "./testing/people.js";
import { adminUrl, createTestDatabase, type TestDatabase } from "./testing/pg.js";
import { createUploadService, type UploadService } from "./uploads/service.js";
import { unusedBytes } from "./uploads/unused.js";

const env = process.env;
const MiB = 1024 * 1024;
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const LOST = "The run was lost before it finished. Retry the job.";

async function apiError(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (e) {
    if (e instanceof ApiError) return `${e.status} ${e.code}`;
    throw e;
  }
  return "no error";
}

describe.skipIf(!adminUrl)("maintenance and deleting uploads (integration)", () => {
  let testDb: TestDatabase;
  let db: Db;
  let queue: FakeQueue;
  let storage: FakeStorage;
  let jobs: JobService;
  let uploads: UploadService;
  let registry: LayerRegistry;
  let logged: string[];

  // biome-ignore lint/suspicious/noExplicitAny: rows are checked field by field.
  const one = async (sql: string, params: unknown[] = []): Promise<any> =>
    (await testDb.query("superuser", sql, params)).rows[0];
  const jobRow = (id: string) => one("select * from karta.jobs where id = $1", [id]);
  const uploadRow = (id: string) => one("select * from karta.uploads where id = $1", [id]);
  /** Moves the last change back, with microseconds, as the worker's now() writes them. */
  const age = (table: "jobs" | "uploads", id: string, minutes: number) =>
    one(
      `update karta.${table} set updated_at =
         date_trunc('second', now()) - make_interval(mins => $2) + interval '123457 microseconds'
       where id = $1`,
      [id, minutes],
    );
  let admin: CurrentUser;
  const failLost = () => jobs.failLost({ olderThanMs: 15 * MINUTE });
  const abortAbandoned = () => uploads.abortAbandoned({ olderThanMs: DAY });

  async function newUpload(status = "done", filename = "rivers.gpkg"): Promise<string> {
    const id = randomUUID();
    await one(
      `insert into karta.uploads (id, storage_key, filename, size, content_type, status)
       values ($1, $2, $3, 10, 'application/octet-stream', $4)`,
      [id, `uploads/${id}/${filename}`, filename, status],
    );
    storage.objects.set(`uploads/${id}/${filename}`, 10);
    return id;
  }

  let tables = 0;
  /** A layer made from the upload, as the worker registers it. */
  async function newLayer(uploadId: string, title: string): Promise<string> {
    const table = `made_${++tables}`;
    await testDb.query(
      "karta_worker",
      `create table karta_data.${table} (karta_fid bigint primary key, geom geometry(Point, 4326));
       grant select on karta_data.${table} to karta_app`,
    );
    const { rows } = await testDb.query(
      "karta_worker",
      `select karta.register_layer('upload', 'karta_data', $1, 'geom', null, $2, $3::jsonb, $4) as id`,
      [table, title, JSON.stringify(allStartingStyles()), uploadId],
    );
    return rows[0].id;
  }

  const ingest = (uploadId: string) =>
    jobs.start({ type: "vector_ingest", payload: { upload_id: uploadId }, uploadId });

  beforeAll(async () => {
    testDb = await createTestDatabase();
    await setupDatabase({
      migrationDatabaseUrl: testDb.urlFor("karta_owner"),
      dataSchema: "karta_data",
    });
    db = createDb(testDb.urlFor("karta_app"), "10s");
    admin = await addPerson(testDb, "Boss", "admin");
  });
  afterAll(async () => {
    await db?.$client.end();
    await testDb?.drop();
  });
  beforeEach(async () => {
    await testDb.query(
      "superuser",
      "delete from karta.layers; delete from karta.jobs; delete from karta.uploads; delete from karta.send_addresses; delete from karta.fonts",
    );
    logged = [];
    const log = (m: string) => logged.push(m);
    queue = fakeQueue();
    storage = fakeStorage();
    jobs = createJobService(db, queue, { log });
    uploads = createUploadService(db, storage, jobs, { maxBytes: 2048 * MiB, log });
    registry = createLayerRegistry(db, { dataSchema: "karta_data", jobs });
  });

  it("deletes what cleanups and purges that went well recorded over 30 days ago (D-247)", async () => {
    const layer = await newLayer(await newUpload(), "Rivers");
    const job = async (type: string, status: string, days: number, layerId: string | null = null) =>
      (
        await one(
          `insert into karta.jobs (type, status, payload, layer_id, finished_at)
           values ($1, $2, '{}', $3, now() - make_interval(days => $4)) returning id`,
          [type, status, layerId, days],
        )
      ).id;
    await job("cleanup", "succeeded", 31);
    await job("tile_cache_purge", "succeeded", 31);
    await job("tile_cache_purge", "succeeded", 400, layer);
    const kept = [
      await job("cleanup", "succeeded", 29),
      await job("cleanup", "failed", 31),
      await job("vector_ingest", "succeeded", 400, layer),
      await job("export", "succeeded", 400),
    ];
    expect(await jobs.deleteOld()).toBe(3);
    expect(await jobs.deleteOld()).toBe(0);
    const { rows } = await testDb.query("superuser", "select id from karta.jobs");
    expect(rows.map((r) => r.id).sort()).toEqual(kept.sort());
  });

  describe("the lock", () => {
    it("is held by one at a time, and free again after its release", async () => {
      const lock = advisoryLock(testDb.urlFor("karta_app"));
      const release = await lock();
      expect(release).not.toBeNull();
      expect(await lock()).toBeNull();
      // A long clean-up doesn't keep the check for lost jobs waiting (D-191).
      const other = await advisoryLock(testDb.urlFor("karta_app"), CLEANUP_LOCK_KEY)();
      expect(other).not.toBeNull();
      await other?.();
      await release?.();
      const again = await lock();
      expect(again).not.toBeNull();
      await again?.();
      expect(
        (
          await one(
            "select count(*)::int as n from pg_stat_activity where datname = current_database() and application_name = 'karta-app maintenance'",
          )
        ).n,
      ).toBe(0);
    });
  });

  describe("lost jobs", () => {
    it("fails a job whose run is unknown or has ended, with its upload", async () => {
      const [a, b] = [await newUpload("uploaded"), await newUpload("processing")];
      const [queued, running] = [await ingest(a), await ingest(b)];
      await one("update karta.jobs set status = 'running' where id = $1", [running.id]);
      await age("jobs", queued.id, 16);
      await age("jobs", running.id, 16);
      queue.states.set("run-1", "unknown").set("run-2", "ended");
      expect(await failLost()).toBe(2);
      for (const [job, upload] of [
        [queued.id, a],
        [running.id, b],
      ] as const) {
        const row = await jobRow(job);
        expect(row).toMatchObject({ status: "failed", error: LOST });
        expect(row.finished_at).toBeInstanceOf(Date);
        expect(await uploadRow(upload)).toMatchObject({ status: "failed", error: LOST });
      }
      // And it can be retried.
      expect((await jobs.retry(queued.id, "system")).status).toBe("queued");
      expect((await uploadRow(a)).status).toBe("uploaded");
    });

    it("fails a job that was never enqueued without asking, but not a fresh one", async () => {
      const old = await jobs.record(db, { type: "noop", payload: {} });
      const fresh = await jobs.record(db, { type: "noop", payload: {} });
      await age("jobs", old.id, 16);
      await age("jobs", fresh.id, 14);
      expect(await failLost()).toBe(1);
      expect((await jobRow(old.id)).error).toBe(
        "The job's start could not be confirmed. Retry it.",
      );
      expect((await jobRow(fresh.id)).status).toBe("queued");
      expect(queue.asked).toEqual([]);
    });

    it("never fails a running job without a run id: the worker has it", async () => {
      const upload = await newUpload("processing");
      const job = await jobs.record(db, {
        type: "vector_ingest",
        payload: { upload_id: upload },
        uploadId: upload,
      });
      await one("update karta.jobs set status = 'running' where id = $1", [job.id]);
      await age("jobs", job.id, 3 * 24 * 60);
      expect(await failLost()).toBe(0);
      expect(queue.asked).toEqual([]);
      expect((await jobRow(job.id)).status).toBe("running");
      expect((await uploadRow(upload)).status).toBe("processing");
      // Once the worker has stored its run, that run is asked about.
      await one("update karta.jobs set hatchet_run_id = 'own' where id = $1", [job.id]);
      await age("jobs", job.id, 16);
      queue.states.set("own", "ended");
      expect(await failLost()).toBe(1);
    });

    it("lets a queued job that the worker starts between the read and the update win", async () => {
      const first = await jobs.start({ type: "noop", payload: {} });
      const queued = await jobs.record(db, { type: "noop", payload: {} });
      await age("jobs", first.id, 16);
      await age("jobs", queued.id, 16);
      queue.whileAsked = async () => {
        await one("update karta.jobs set status = 'running', updated_at = now() where id = $1", [
          queued.id,
        ]);
      };
      expect(await failLost()).toBe(0);
      expect((await jobRow(queued.id)).status).toBe("running");
    });

    it("leaves a run that is still active for days", async () => {
      const upload = await newUpload("processing");
      const job = await ingest(upload);
      await age("jobs", job.id, 5 * 24 * 60);
      expect(await failLost()).toBe(0);
      expect(queue.asked).toEqual(["run-1"]);
      expect((await jobRow(job.id)).status).toBe("queued");
      expect((await uploadRow(upload)).status).toBe("processing");
    });

    it("changes nothing when Hatchet cannot be asked, asks once and logs once", async () => {
      const [a, b] = [
        await jobs.start({ type: "noop", payload: {} }),
        await jobs.start({ type: "noop", payload: {} }),
      ];
      const never = await jobs.record(db, { type: "noop", payload: {} });
      await age("jobs", a.id, 30);
      await age("jobs", b.id, 20);
      await age("jobs", never.id, 60);
      queue.states.set("run-1", new Error("connect ECONNREFUSED")).set("run-2", "unknown");
      expect(await failLost()).toBe(0);
      expect(queue.asked).toEqual(["run-1"]);
      expect(logged).toEqual([
        "Could not ask Hatchet about quiet jobs; left as they are: connect ECONNREFUSED",
      ]);
      const { rows } = await testDb.query("superuser", "select distinct status from karta.jobs");
      expect(rows).toEqual([{ status: "queued" }]);
    });

    it("lets a job that finishes between the check and the update win", async () => {
      const upload = await newUpload("processing");
      const job = await ingest(upload);
      await one("update karta.jobs set status = 'running' where id = $1", [job.id]);
      await age("jobs", job.id, 16);
      queue.states.set("run-1", "ended");
      queue.whileAsked = async () => {
        await testDb.query(
          "karta_worker",
          `begin;
           update karta.uploads set status = 'done', updated_at = now() where id = '${upload}';
           update karta.jobs set status = 'succeeded', finished_at = now(), updated_at = now()
             where id = '${job.id}' and status = 'running';
           commit`,
        );
      };
      expect(await failLost()).toBe(0);
      expect(await jobRow(job.id)).toMatchObject({ status: "succeeded", error: null });
      expect((await uploadRow(upload)).status).toBe("done");
    });

    it("lets progress between the check and the update win, though the status is the same", async () => {
      const job = await jobs.start({ type: "noop", payload: {} });
      await one("update karta.jobs set status = 'running' where id = $1", [job.id]);
      await age("jobs", job.id, 16);
      queue.states.set("run-1", "unknown");
      queue.whileAsked = async () => {
        // One microsecond: a comparison in milliseconds would miss it.
        await one(
          "update karta.jobs set updated_at = updated_at + interval '1 microsecond' where id = $1",
          [job.id],
        );
      };
      expect(await failLost()).toBe(0);
      expect((await jobRow(job.id)).status).toBe("running");
    });

    it("lets a job retried between the check and the update win", async () => {
      const upload = await newUpload("uploaded");
      const job = await ingest(upload);
      await age("jobs", job.id, 16);
      queue.states.set("run-1", "ended");
      queue.whileAsked = async () => {
        queue.whileAsked = undefined;
        await jobs.cancel(job.id, "system");
        await jobs.retry(job.id, "system");
      };
      expect(await failLost()).toBe(0);
      expect(await jobRow(job.id)).toMatchObject({ status: "queued", hatchet_run_id: "run-2" });
      expect((await uploadRow(upload)).status).toBe("uploaded");
    });

    it("goes by the last change, not by when the job was made", async () => {
      const job = await jobs.start({ type: "noop", payload: {} });
      await one("update karta.jobs set created_at = now() - interval '3 days' where id = $1", [
        job.id,
      ]);
      queue.states.set("run-1", "unknown");
      expect(await failLost()).toBe(0);
      expect(queue.asked).toEqual([]);
    });

    it("leaves the done upload of a reprocess, and follows a font unless it is ready", async () => {
      const upload = await newUpload("done", "dem.tif");
      const rebuild = await jobs.start({
        type: "raster_build",
        payload: { upload_id: upload },
        uploadId: upload,
      });
      await age("jobs", rebuild.id, 16);
      const fonts: string[] = [];
      for (const status of ["pending", "ready"]) {
        const { id } = await one(
          `insert into karta.fonts (filename, source_key, status) values ('a.ttf', $1, $2) returning id`,
          [`fonts/${status}`, status],
        );
        const job = await jobs.start({ type: "glyph_build", payload: { font_id: id } });
        await age("jobs", job.id, 16);
        fonts.push(id);
      }
      for (const run of ["run-1", "run-2", "run-3"]) queue.states.set(run, "unknown");
      expect(await failLost()).toBe(3);
      expect(await uploadRow(upload)).toMatchObject({ status: "done", error: null });
      const font = (id?: string) =>
        one("select status, error from karta.fonts where id = $1", [id]);
      expect(await font(fonts[0])).toEqual({ status: "failed", error: LOST });
      expect(await font(fonts[1])).toEqual({ status: "ready", error: null });
    });

    it("stops between jobs when asked to", async () => {
      const job = await jobs.record(db, { type: "noop", payload: {} });
      await age("jobs", job.id, 16);
      expect(await jobs.failLost({ olderThanMs: 1000, signal: AbortSignal.abort() })).toBe(0);
      expect((await jobRow(job.id)).status).toBe("queued");
    });
  });

  describe("abandoned uploads", () => {
    const multipart = async () => {
      const created = await uploads.create(
        { filename: "big.gpkg", size: 70 * MiB, contentType: "" },
        admin,
      );
      const row = await uploadRow(created.upload.id);
      return {
        id: created.upload.id,
        key: row.storage_key as string,
        multipartId: row.multipart_upload_id as string,
        parts: Array.from({ length: 5 }, (_, i) => ({ partNumber: i + 1, etag: "e" })),
      };
    };

    it("aborts old pending uploads: the parts, and any whole object", async () => {
      const old = await multipart();
      // A completed multipart whose job was refused is a single object.
      const whole = await newUpload("pending");
      const fresh = await newUpload("pending");
      const done = await newUpload("done");
      await age("uploads", old.id, 24 * 60 + 1);
      await age("uploads", whole, 24 * 60 + 1);
      await age("uploads", fresh, 24 * 60 - 1);
      await age("uploads", done, 99 * 60);
      expect(await abortAbandoned()).toBe(2);
      expect(storage.aborted).toEqual([old.multipartId]);
      expect(await uploadRow(old.id)).toMatchObject({
        status: "aborted",
        multipart_upload_id: null,
      });
      expect((await uploadRow(whole)).status).toBe("aborted");
      expect([...storage.objects.keys()].sort()).toEqual(
        [fresh, done].map((id) => `uploads/${id}/rivers.gpkg`).sort(),
      );
      expect((await uploadRow(fresh)).status).toBe("pending");
    });

    it("signing parts counts as a change", async () => {
      const upload = await multipart();
      await age("uploads", upload.id, 25 * 60);
      await uploads.signParts(upload.id, [1], admin);
      expect(await abortAbandoned()).toBe(0);
      expect((await uploadRow(upload.id)).status).toBe("pending");
    });

    it("but nothing keeps one for longer than a week (D-196)", async () => {
      const [old, young] = [await multipart(), await multipart()];
      const born = (id: string, days: number) =>
        one(
          "update karta.uploads set created_at = now() - make_interval(days => $2) where id = $1",
          [id, days],
        );
      await born(old.id, 8);
      await born(young.id, 6);
      await uploads.signParts(old.id, [1], admin);
      expect(await abortAbandoned()).toBe(1);
      expect((await uploadRow(old.id)).status).toBe("aborted");
      expect((await uploadRow(young.id)).status).toBe("pending");
    });

    it("keeps one that storage refused for the next pass, and goes on with the others", async () => {
      const [bad, good] = [await multipart(), await multipart()];
      await age("uploads", bad.id, 26 * 60);
      await age("uploads", good.id, 25 * 60);
      storage.beforeDelete = (key) => {
        if (key === bad.key) throw new Error("storage is down");
      };
      expect(await abortAbandoned()).toBe(1);
      expect((await uploadRow(good.id)).status).toBe("aborted");
      expect(await uploadRow(bad.id)).toMatchObject({
        status: "pending",
        multipart_upload_id: bad.multipartId,
      });
      expect(logged.join("\n")).toContain(`Could not abort abandoned upload ${bad.id}`);
      storage.beforeDelete = undefined;
      expect(await abortAbandoned()).toBe(1);
      expect(storage.multipart.size).toBe(0);
    });

    it("an upload completed while it is swept: the sweep wins, and no job is made", async () => {
      const upload = await multipart();
      await age("uploads", upload.id, 25 * 60);
      let completing: Promise<string> | undefined;
      storage.beforeDelete = async () => {
        completing ??= apiError(uploads.complete(upload.id, upload.parts, admin));
        // Time for it to reach the row, which the sweep has locked.
        await new Promise((r) => setTimeout(r, 200));
      };
      expect(await abortAbandoned()).toBe(1);
      expect(await completing).toBe("409 upload_not_pending");
      expect(storage.completed).toEqual([]);
      expect(queue.enqueued).toEqual([]);
      expect((await uploadRow(upload.id)).status).toBe("aborted");
    });

    it("a sweep while an old upload is being completed: the completion wins", async () => {
      const upload = await multipart();
      await age("uploads", upload.id, 25 * 60);
      storage.completedSize = 70 * MiB;
      let swept: number | undefined;
      const complete = storage.completeMultipartUpload;
      storage.completeMultipartUpload = async (...args) => {
        const result = await complete(...args);
        swept = await abortAbandoned();
        return result;
      };
      const done = await uploads.complete(upload.id, upload.parts, admin);
      expect(swept).toBe(0);
      expect(done.upload.status).toBe("uploaded");
      expect(storage.objects.has(upload.key)).toBe(true);
    });

    it("skips one that changed after the pass listed it", async () => {
      const [first, second] = [await multipart(), await multipart()];
      await age("uploads", first.id, 26 * 60);
      await age("uploads", second.id, 25 * 60);
      storage.beforeDelete = async (key) => {
        if (key === first.key) await uploads.signParts(second.id, [1], admin);
      };
      expect(await abortAbandoned()).toBe(1);
      expect((await uploadRow(second.id)).status).toBe("pending");
    });
  });

  describe("late files of aborted uploads", () => {
    it("deletes them again after the URLs expire, a few times, within the window", async () => {
      const [recent, late, old] = [
        await newUpload("aborted"),
        await newUpload("aborted"),
        await newUpload("aborted"),
      ];
      const done = await newUpload("done");
      await age("uploads", recent, 64);
      await age("uploads", late, 66);
      await age("uploads", old, 7 * 24 * 60 + 1);
      await age("uploads", done, 66);
      const deleted: string[] = [];
      storage.beforeDelete = (key) => {
        deleted.push(key);
      };
      const key = `uploads/${late}/rivers.gpkg`;
      for (let pass = 0; pass < 5; pass++) await uploads.deleteLateFiles();
      expect(deleted).toEqual([key, key, key]);
      expect(storage.objects.has(key)).toBe(false);
      expect(storage.objects.size).toBe(3);
    });

    it("tries one that storage refused again, and does the others", async () => {
      const [bad, good] = [await newUpload("aborted"), await newUpload("aborted")];
      await age("uploads", bad, 90);
      await age("uploads", good, 80);
      storage.beforeDelete = (key) => {
        if (key.includes(bad)) throw new Error("storage is down");
      };
      expect(await uploads.deleteLateFiles()).toBe(1);
      storage.beforeDelete = undefined;
      expect(await uploads.deleteLateFiles()).toBe(2);
      expect(storage.objects.size).toBe(0);
    });

    it.skipIf(env.KARTA_TEST_STORAGE !== "true")(
      "a single PUT that lands after its abort is deleted (RustFS)",
      async () => {
        const base = (env.KARTA_STORAGE_PREFIX ?? "").replace(/\/*$/, "");
        const real = createStorage(
          {
            endpoint: env.KARTA_STORAGE_ENDPOINT ?? "",
            bucket: env.KARTA_STORAGE_BUCKET ?? "",
            prefix: `${base ? `${base}/` : ""}m24-test-${randomUUID()}/`,
            region: env.KARTA_STORAGE_REGION ?? "us-east-1",
            accessKey: env.KARTA_STORAGE_ADMIN_ACCESS_KEY || (env.KARTA_STORAGE_ACCESS_KEY ?? ""),
            secretKey: env.KARTA_STORAGE_ADMIN_SECRET_KEY || (env.KARTA_STORAGE_SECRET_KEY ?? ""),
          },
          env.KARTA_PUBLIC_STORAGE_URL ?? "",
          { requestTimeoutMs: 30_000 },
        );
        const service = createUploadService(db, real, jobs, { maxBytes: MiB });
        const created = await service.create(
          { filename: "a.gpkg", size: 4, contentType: "" },
          admin,
        );
        if (created.method !== "single") throw new Error("expected a single PUT");
        const { id } = created.upload;
        const key = (await uploadRow(id)).storage_key;
        try {
          await service.abort(id, admin);
          const put = await fetch(created.url, {
            method: "PUT",
            body: "late",
            headers: created.headers,
          });
          expect(put.status).toBe(200);
          expect(await real.head(key)).toMatchObject({ size: 4 });
          expect(await apiError(service.delete(id, admin))).toBe("409 upload_pending");
          expect(await service.deleteLateFiles()).toBe(0);
          await age("uploads", id, 66);
          expect(await service.deleteLateFiles()).toBe(1);
          expect(await real.head(key)).toBeNull();
          await service.delete(id, admin);
        } finally {
          await real.delete(key);
        }
      },
    );
  });

  describe("deleting an upload", () => {
    const inUse = async (promise: Promise<unknown>) => {
      const error = await promise.then(
        () => undefined,
        (e: unknown) => e,
      );
      if (!(error instanceof ApiError)) throw error ?? new Error("not refused");
      expect(`${error.status} ${error.code}`).toBe("409 upload_in_use");
      return { message: error.message, ...error.details } as {
        message: string;
        layers: { id: string; slug: string; title: string }[];
      };
    };

    it("deletes the file and the record; its jobs stay but cannot be retried", async () => {
      const id = await newUpload("failed");
      const job = await ingest(id);
      await jobs.cancel(job.id, "system");
      await uploads.delete(id.toUpperCase(), admin);
      expect(await uploadRow(id)).toBeUndefined();
      expect(storage.objects.size).toBe(0);
      expect(await jobRow(job.id)).toMatchObject({ status: "cancelled", upload_id: null });
      await expect(jobs.retry(job.id, "system")).rejects.toMatchObject({
        status: 409,
        code: "job_not_retryable",
        message: "The uploaded file was deleted.",
      });
      expect((await jobRow(job.id)).status).toBe("cancelled");
      expect(await apiError(uploads.delete(id, admin))).toBe("404 upload_not_found");
      expect(await apiError(uploads.delete("nope", admin))).toBe("404 upload_not_found");
    });

    it("finds a file sent again to an address whose upload is gone (D-196)", async () => {
      const { upload } = await uploads.create(
        { filename: "again.gpkg", size: 10, contentType: "" },
        admin,
      );
      const key = (await uploadRow(upload.id)).storage_key;
      storage.objects.set(key, 10);
      const { job } = await uploads.complete(upload.id, undefined, admin);
      await jobs.cancel(job.id, "system");
      const minutesAgo = (column: string, minutes: number) =>
        one(
          `update karta.send_addresses set ${column} = now() - make_interval(mins => $2)
           where storage_key = $1`,
          [key, minutes],
        );
      const address = () => one("select * from karta.send_addresses where storage_key = $1", [key]);
      // As long as the upload has its file, the clean-up leaves it alone.
      await minutesAgo("ends_at", 21);
      expect(await uploads.deleteLateFiles()).toBe(0);
      expect(storage.objects.has(key)).toBe(true);

      await uploads.delete(upload.id, admin);
      expect(await uploadRow(upload.id)).toBeUndefined();
      storage.objects.set(key, 10);
      // Not while a file may be on its way.
      await minutesAgo("ends_at", 19);
      expect(await uploads.deleteLateFiles()).toBe(0);
      await minutesAgo("ends_at", 21);
      storage.beforeDelete = () => {
        throw new Error("storage is down");
      };
      expect(await uploads.deleteLateFiles()).toBe(0);
      storage.beforeDelete = undefined;
      expect(await uploads.deleteLateFiles()).toBe(1);
      expect(storage.objects.has(key)).toBe(false);

      // Once more a day later, for one that was sent very slowly.
      storage.objects.set(key, 10);
      expect(await uploads.deleteLateFiles()).toBe(0);
      await minutesAgo("cleaned_at", 24 * 60 + 1);
      expect(await uploads.deleteLateFiles()).toBe(1);
      expect(storage.objects.has(key)).toBe(false);
      expect(await address()).toBeUndefined();

      // One whose upload stays is forgotten after that day.
      const kept = (
        await uploads.create({ filename: "kept.gpkg", size: 10, contentType: "" }, admin)
      ).upload.id;
      const keptKey = (await uploadRow(kept)).storage_key;
      storage.objects.set(keptKey, 10);
      await one("update karta.send_addresses set ends_at = now() - interval '25 hours'");
      expect(await uploads.deleteLateFiles()).toBe(0);
      expect(await one("select * from karta.send_addresses")).toBeUndefined();
      expect(storage.objects.has(keptKey)).toBe(true);
    });

    it("refuses a pending upload, and an aborted one until its URLs have expired", async () => {
      const { upload } = await uploads.create(
        { filename: "big.gpkg", size: 70 * MiB, contentType: "" },
        admin,
      );
      await expect(uploads.delete(upload.id, admin)).rejects.toMatchObject({
        status: 409,
        code: "upload_pending",
        message: "The file is still being uploaded. Abort it first.",
      });
      expect(storage.multipart.size).toBe(1);
      await uploads.abort(upload.id, admin);
      await age("uploads", upload.id, 64);
      await expect(uploads.delete(upload.id, admin)).rejects.toMatchObject({
        status: 409,
        code: "upload_pending",
        message:
          "The upload was aborted a moment ago and may still be arriving. Try again in an hour.",
      });
      await age("uploads", upload.id, 66);
      await uploads.delete(upload.id, admin);
      expect(await uploadRow(upload.id)).toBeUndefined();
    });

    it("refuses while a layer came from it, naming the layer in `layers` only", async () => {
      const id = await newUpload();
      const layerId = await newLayer(id, "Roads");
      const refused = await inUse(uploads.delete(id, admin));
      expect(refused.layers).toEqual([{ id: layerId, slug: "roads", title: "Roads" }]);
      expect(refused.message).toBe("A layer still uses this file.");
      expect(storage.objects.size).toBe(1);
    });

    it("refuses while a job reads it, but not for the job that drops a table", async () => {
      const id = await newUpload("uploaded");
      const job = await ingest(id);
      expect(await inUse(uploads.delete(id, admin))).toEqual({
        message: "A job is still reading this file.",
        layers: [],
      });
      await one("update karta.jobs set status = 'running' where id = $1", [job.id]);
      await inUse(uploads.delete(id, admin));
      await one("update karta.jobs set status = 'failed' where id = $1", [job.id]);
      await jobs.start({ type: "drop_uploaded_table", payload: { table: "t" }, uploadId: id });
      await uploads.delete(id, admin);
      expect(await uploadRow(id)).toBeUndefined();
    });

    it("brings the record back when storage fails", async () => {
      const id = await newUpload();
      storage.beforeDelete = () => {
        throw new Error("storage is down");
      };
      await expect(uploads.delete(id, admin)).rejects.toThrow("storage is down");
      expect((await uploadRow(id)).status).toBe("done");
      storage.beforeDelete = undefined;
      await uploads.delete(id, admin);
      expect(storage.objects.size).toBe(0);
    });

    it("a retry while the file is being deleted waits, then is refused", async () => {
      const id = await newUpload("failed");
      const job = await ingest(id);
      await jobs.cancel(job.id, "system");
      let retrying: Promise<string> | undefined;
      storage.beforeDelete = async () => {
        retrying ??= apiError(jobs.retry(job.id, "system"));
        await new Promise((r) => setTimeout(r, 200));
      };
      await uploads.delete(id, admin);
      expect(await retrying).toBe("409 job_not_retryable");
      expect((await jobRow(job.id)).status).toBe("cancelled");
      expect(queue.enqueued).toHaveLength(1);
    });

    it("a load that commits its layer while the delete waits for the row is seen", async () => {
      const id = await newUpload("processing");
      const job = await ingest(id);
      await one("update karta.jobs set status = 'running' where id = $1", [job.id]);
      const worker = createDb(testDb.urlFor("karta_worker"), "10s");
      try {
        const client = await worker.$client.connect();
        try {
          await client.query("begin");
          await client.query(
            "create table karta_data.race_1 (karta_fid bigint primary key, geom geometry(Point, 4326))",
          );
          await client.query("grant select on karta_data.race_1 to karta_app");
          await client.query(
            `select karta.register_layer('upload', 'karta_data', 'race_1', 'geom', null, 'Race', $1::jsonb, $2)`,
            [JSON.stringify(allStartingStyles()), id],
          );
          await client.query("update karta.uploads set status = 'done' where id = $1", [id]);
          await client.query("update karta.jobs set status = 'succeeded' where id = $1", [job.id]);
          const deleting = inUse(uploads.delete(id, admin));
          await new Promise((r) => setTimeout(r, 200));
          await client.query("commit");
          expect((await deleting).layers.map((l) => l.title)).toEqual(["Race"]);
        } finally {
          client.release();
        }
      } finally {
        await worker.$client.end();
      }
      expect((await uploadRow(id)).status).toBe("done");
    });

    it("a completion aborted meanwhile makes no job and leaves no file", async () => {
      for (const gone of [false, true]) {
        const { upload } = await uploads.create(
          { filename: "a.gpkg", size: 5, contentType: "" },
          admin,
        );
        const key = (await uploadRow(upload.id)).storage_key;
        storage.objects.set(key, 5);
        const head = storage.head;
        storage.head = async (k) => {
          const found = await head(k);
          await uploads.abort(upload.id, admin);
          if (gone) await one("delete from karta.uploads where id = $1", [upload.id]);
          // The file lands after the abort deleted it.
          storage.objects.set(key, 5);
          return found;
        };
        expect(await apiError(uploads.complete(upload.id, undefined, admin))).toBe(
          gone ? "404 upload_not_found" : "409 upload_not_pending",
        );
        storage.head = head;
        expect(storage.objects.has(key)).toBe(false);
      }
      expect(queue.enqueued).toEqual([]);
    });

    it("of two completions at once, the one that loses keeps the file", async () => {
      const { upload } = await uploads.create(
        { filename: "a.gpkg", size: 5, contentType: "" },
        admin,
      );
      const key = (await uploadRow(upload.id)).storage_key;
      storage.objects.set(key, 5);
      const head = storage.head;
      storage.head = async (k) => {
        storage.head = head;
        const found = await head(k);
        await uploads.complete(upload.id, undefined, admin);
        return found;
      };
      expect(await apiError(uploads.complete(upload.id, undefined, admin))).toBe(
        "409 upload_not_pending",
      );
      expect(storage.objects.has(key)).toBe(true);
      expect(queue.enqueued).toHaveLength(1);
    });

    it("leaves the pool free while storage hangs", async () => {
      const ids = await Promise.all(Array.from({ length: 14 }, () => newUpload("failed")));
      let open = () => {};
      const gate = new Promise<void>((resolve) => {
        open = resolve;
      });
      let hanging = 0;
      let most = 0;
      storage.beforeDelete = async () => {
        most = Math.max(most, ++hanging);
        await gate;
        hanging--;
      };
      const deleting = Promise.all(ids.map((id) => uploads.delete(id, admin)));
      await expect.poll(() => hanging).toBe(2);
      // Everything else still gets a connection.
      expect((await uploads.list({}, admin)).total).toBe(14);
      expect(db.$client.waitingCount).toBe(0);
      open();
      await deleting;
      expect(most).toBe(2);
      expect((await uploads.list({}, admin)).total).toBe(0);
    });

    it("records its own id in the job when the URL has it in capitals", async () => {
      const { upload } = await uploads.create(
        { filename: "a.gpkg", size: 5, contentType: "" },
        admin,
      );
      storage.objects.set((await uploadRow(upload.id)).storage_key, 5);
      await uploads.complete(upload.id.toUpperCase(), undefined, admin);
      expect(queue.enqueued[0]?.input.upload_id).toBe(upload.id);
    });
  });

  describe("files that no layer uses (D-258)", () => {
    /** A load of `uploadId` into the layer that went well, so many days ago. */
    const loaded = (
      uploadId: string,
      layerId: string | null,
      daysAgo: number,
      { type = "vector_ingest", status = "succeeded", layerIds = [] as string[] } = {},
    ) =>
      one(
        `insert into karta.jobs (type, status, payload, result, layer_id, upload_id, finished_at)
         values ($1, $2, '{}', $3::jsonb, $4, $5, now() - make_interval(secs => $6 * 86400.0))`,
        [type, status, JSON.stringify({ layer_ids: layerIds }), layerId, uploadId, daysAgo],
      );
    /** As the worker ends a replace: the layer's data now comes from this file. */
    async function replace(layerId: string, uploadId: string, daysAgo: number): Promise<void> {
      await one("update karta.layers set upload_id = $2 where id = $1", [layerId, uploadId]);
      await loaded(uploadId, layerId, daysAgo);
    }
    /** The pass, for files that the clean-up has known as earlier ones for long, as after some days. */
    async function deleteReplaced(service: UploadService = uploads): Promise<number> {
      await one("update karta.uploads set earlier_since = now() - interval '30 days'");
      return service.deleteReplaced();
    }
    const left = async () =>
      (await testDb.query("superuser", "select id from karta.uploads")).rows.map((r) => r.id);
    const withDays = (unusedUploadDays: number | undefined) =>
      createUploadService(db, storage, jobs, {
        maxBytes: 2048 * MiB,
        unusedUploadDays,
        log: (m) => logged.push(m),
      });
    /** Says that the clean-up found the file to be an earlier one so many days ago. */
    const earlierFor = (id: string, days: number) =>
      one(
        "update karta.uploads set earlier_since = now() - make_interval(secs => $2 * 86400.0) where id = $1",
        [id, days],
      );
    /** Says that the clean-up found the file unused so many days ago. */
    const unusedFor = (id: string, days: number) =>
      one(
        "update karta.uploads set unused_since = now() - make_interval(secs => $2 * 86400.0) where id = $1",
        [id, days],
      );

    it("keeps the present file and the one before of a layer whose data was replaced", async () => {
      const [first, second, third] = [
        await newUpload("done", "a.gpkg"),
        await newUpload("done", "b.gpkg"),
        await newUpload("done", "c.gpkg"),
      ] as [string, string, string];
      const layer = await newLayer(first, "Roads");
      await loaded(first, layer, 40);
      // One replace: nothing is older than the one before.
      await replace(layer, second, 30);
      expect(await deleteReplaced()).toBe(0);
      await replace(layer, third, 20);
      expect(await deleteReplaced()).toBe(1);
      expect((await left()).sort()).toEqual([second, third].sort());
      expect(storage.objects.has(`uploads/${first}/a.gpkg`)).toBe(false);
      expect(logged.join("\n")).toContain(`Deleted upload ${first}`);
      const fourth = await newUpload("done", "d.gpkg");
      await replace(layer, fourth, 10);
      expect(await deleteReplaced()).toBe(1);
      expect((await left()).sort()).toEqual([third, fourth].sort());
      expect(await deleteReplaced()).toBe(0);
    });

    it("waits for the grace period of replaced builds before an earlier file goes", async () => {
      const HOUR = 1 / 24;
      const [first, second, third] = [
        await newUpload("done", "a.gpkg"),
        await newUpload("done", "b.gpkg"),
        await newUpload("done", "c.gpkg"),
      ] as [string, string, string];
      const layer = await newLayer(first, "Roads");
      await loaded(first, layer, 400);
      await replace(layer, second, 300);
      // The second replace, which pushed the first file out, went well 23 hours ago.
      await replace(layer, third, 23 * HOUR);
      expect(await deleteReplaced()).toBe(0);
      expect(await left()).toHaveLength(3);
      // A shorter period, as KARTA_BUILD_GRACE_PERIOD=22h: it is past.
      const withGrace = (replacedGraceSeconds: number) =>
        createUploadService(db, storage, jobs, { maxBytes: 2048 * MiB, replacedGraceSeconds });
      expect(await deleteReplaced(withGrace(24 * 3600 + 60))).toBe(0);
      // 25 hours ago: past the day.
      await one(
        "update karta.jobs set finished_at = now() - interval '25 hours' where upload_id = $1",
        [third],
      );
      expect(await deleteReplaced(withGrace(26 * 3600))).toBe(0);
      expect(await deleteReplaced()).toBe(1);
      expect((await left()).sort()).toEqual([second, third].sort());
    });

    it("counts the period from the load that pushed the file out, for each layer", async () => {
      const files: string[] = [];
      for (const name of ["a", "b", "c", "d"]) files.push(await newUpload("done", `${name}.gpkg`));
      const [first, second, third, fourth] = files as [string, string, string, string];
      const layer = await newLayer(first, "Roads");
      await loaded(first, layer, 400);
      await replace(layer, second, 300);
      await replace(layer, third, 200);
      // Replaced again an hour ago: the first file left long ago, the second only now.
      await replace(layer, fourth, 1 / 24);
      expect(await deleteReplaced()).toBe(1);
      expect((await left()).sort()).toEqual([second, third, fourth].sort());
      // The present file was processed again a moment ago: that changes nothing.
      await one(
        "update karta.jobs set finished_at = now() - interval '2 days' where upload_id = $1",
        [fourth],
      );
      await loaded(fourth, layer, 0);
      expect(await deleteReplaced()).toBe(1);
      expect((await left()).sort()).toEqual([third, fourth].sort());
    });

    it("knows the first file of every layer made from one file, and keeps what another layer uses", async () => {
      const [first, second, third] = [
        await newUpload("done", "a.gpkg"),
        await newUpload("done", "b.gpkg"),
        await newUpload("done", "c.gpkg"),
      ] as [string, string, string];
      const roads = await newLayer(first, "Roads");
      const rivers = await newLayer(first, "Rivers");
      // The job names the first layer; its result names both.
      await loaded(first, roads, 40, { layerIds: [roads, rivers] });
      await replace(rivers, second, 30);
      await replace(rivers, third, 20);
      // Roads still uses the first file.
      expect(await deleteReplaced()).toBe(0);
      const other = await newUpload("done", "d.gpkg");
      await replace(roads, other, 10);
      // For Roads it is the one before.
      expect(await deleteReplaced()).toBe(0);
      const last = await newUpload("done", "e.gpkg");
      await replace(roads, last, 5);
      expect(await deleteReplaced()).toBe(1);
      expect(await uploadRow(first)).toBeUndefined();
      expect((await left()).sort()).toEqual([second, third, other, last].sort());
    });

    it("leaves files that failed, that a job reads, that a schedule fetched, and those of layers that are gone", async () => {
      const [first, second, third] = [
        await newUpload("done", "a.gpkg"),
        await newUpload("done", "b.gpkg"),
        await newUpload("done", "c.gpkg"),
      ] as [string, string, string];
      const layer = await newLayer(first, "Roads");
      await loaded(first, layer, 40);
      await replace(layer, second, 30);
      await replace(layer, third, 20);
      // A load of a file that failed is no earlier file of the layer.
      const failed = await newUpload("failed", "bad.gpkg");
      await loaded(failed, layer, 35, { status: "failed" });
      // A job reads the oldest again.
      const { id: reading } = await one(
        `insert into karta.jobs (type, status, payload, upload_id)
         values ('vector_ingest', 'running', '{}', $1) returning id`,
        [first],
      );
      expect(await deleteReplaced()).toBe(0);
      await one("update karta.jobs set status = 'failed' where id = $1", [reading]);
      // A schedule's file goes by the schedule's rule.
      await one("update karta.uploads set schedule_layer_id = $2 where id = $1", [first, layer]);
      expect(await deleteReplaced()).toBe(0);
      await one("update karta.uploads set schedule_layer_id = null where id = $1", [first]);
      // The layer is gone: its files are files that no layer uses, and wait for the setting.
      await one("delete from karta.layers where id = $1", [layer]);
      expect(await deleteReplaced()).toBe(0);
      expect((await left()).sort()).toEqual([first, second, third, failed].sort());
    });

    it("deletes nothing for the grace period after the upgrade that brought it", async () => {
      const [first, second, third] = [
        await newUpload("done", "a.gpkg"),
        await newUpload("done", "b.gpkg"),
        await newUpload("done", "c.gpkg"),
      ] as [string, string, string];
      const layer = await newLayer(first, "Roads");
      await loaded(first, layer, 400);
      await replace(layer, second, 300);
      await replace(layer, third, 200);
      // The first round: the files were never looked at, and are written down only now.
      expect(await uploads.deleteReplaced()).toBe(0);
      expect(await uploads.deleteUnused()).toBe(0);
      expect(await uploads.deleteReplaced()).toBe(0);
      // Earlier files, not unused ones.
      expect(await uploadRow(first)).toMatchObject({ unused_since: null });
      expect((await uploadRow(first)).earlier_since).not.toBeNull();
      expect((await uploadRow(third)).earlier_since).toBeNull();
      await earlierFor(first, 23 / 24);
      expect(await uploads.deleteReplaced()).toBe(0);
      await earlierFor(first, 25 / 24);
      expect(await uploads.deleteReplaced()).toBe(1);
      expect((await left()).sort()).toEqual([second, third].sort());
    });

    it("does not take an earlier file of a living layer for a file that no layer uses", async () => {
      const service = withDays(30);
      const [first, second, third] = [
        await newUpload("done", "a.gpkg"),
        await newUpload("done", "b.gpkg"),
        await newUpload("done", "c.gpkg"),
      ] as [string, string, string];
      await one("update karta.uploads set counts_for = $1", [admin.id]);
      const layer = await newLayer(first, "Roads");
      await loaded(first, layer, 400);
      await replace(layer, second, 300);
      await replace(layer, third, 1 / 24);
      // Not in the list of unused files, nor in what the person is told they could free.
      expect((await uploads.list({ unused: true }, admin)).total).toBe(0);
      expect(await unusedBytes(db, admin.id)).toBe(0);
      const { uploads: listed, ownSize } = await uploads.list(
        { sort: { field: "filename", descending: false } },
        admin,
      );
      expect(ownSize).toBe(30);
      expect(listed.map((u) => [u.filename, u.inUse, u.mine, u.layerCount])).toEqual([
        ["a.gpkg", null, true, 0],
        ["b.gpkg", null, true, 0],
        ["c.gpkg", "layer", true, 1],
      ]);
      const roads = { id: layer, slug: "roads", title: "Roads" };
      expect(listed[2]).toMatchObject({ layers: [roads], earlierOf: null });
      // The one before stays; the older one goes a day after the load that pushed it out.
      expect(listed[1]?.earlierOf).toEqual({ layer: roads, deletedAfter: null });
      expect(listed[0]?.earlierOf).toMatchObject({ layer: roads });
      const after = listed[0]?.earlierOf?.deletedAfter?.getTime() ?? 0;
      expect(Math.abs(after - (Date.now() + 24 * 60 * MINUTE))).toBeLessThan(2 * MINUTE);
      expect((await uploads.get(second, admin)).upload.earlierOf).toEqual({
        layer: roads,
        deletedAfter: null,
      });
      // The setting for unused files leaves them, however long ago they were replaced.
      expect(await service.deleteUnused()).toBe(0);
      for (const id of [first, second]) {
        await unusedFor(id, 400);
        await earlierFor(id, 400);
      }
      expect(await service.deleteUnused()).toBe(0);
      expect(await uploadRow(second)).toMatchObject({ unused_since: null });
      expect(await left()).toHaveLength(3);
      // The layer goes, and its file is kept: now all three are unused, counted from now.
      await registry.remove(layer, null);
      expect(await service.deleteUnused()).toBe(0);
      expect(await uploadRow(second)).toMatchObject({ earlier_since: null });
      expect((await uploadRow(second)).unused_since).not.toBeNull();
      expect(await uploads.list({ unused: true }, admin)).toMatchObject({ total: 3, ownSize: 30 });
      expect(await unusedBytes(db, admin.id)).toBe(30);
      expect((await uploads.get(second, admin)).upload.earlierOf).toBeNull();
      for (const id of [first, second, third]) await unusedFor(id, 31);
      // Their loads ended long ago.
      await one("update karta.jobs set updated_at = now() - interval '40 days'");
      expect(await service.deleteUnused()).toBe(3);
      expect(logged.join("\n")).not.toContain("1 days");
    });

    it('says "1 day" in its log line', async () => {
      const id = await newUpload("done", "a.gpkg");
      const service = withDays(1);
      await service.deleteUnused();
      await unusedFor(id, 2);
      expect(await service.deleteUnused()).toBe(1);
      expect(logged.join("\n")).toContain(`Deleted upload ${id}: no layer had used it for 1 day.`);
    });

    it("deletes nothing without the setting, and writes down since when a file is unused", async () => {
      const used = await newUpload("done", "used.gpkg");
      await newLayer(used, "Roads");
      const unused = await newUpload("done", "unused.gpkg");
      await one("update karta.uploads set created_at = now() - interval '900 days'");
      for (const service of [uploads, withDays(0)]) {
        expect(await service.deleteUnused()).toBe(0);
      }
      expect((await uploadRow(used)).unused_since).toBeNull();
      const { unused_since: since, updated_at: updated } = await uploadRow(unused);
      expect(Date.now() - since.getTime()).toBeLessThan(MINUTE);
      await unusedFor(unused, 900);
      expect(await uploads.deleteUnused()).toBe(0);
      expect((await left()).sort()).toEqual([used, unused].sort());
      // The record's last change is not this.
      expect((await uploadRow(unused)).updated_at).toEqual(updated);
    });

    it("with the setting, deletes done, failed and never-loaded files that nothing has used for so long", async () => {
      const service = withDays(30);
      const old: Record<string, string> = {};
      const fresh: Record<string, string> = {};
      for (const status of ["uploaded", "processing", "done", "failed"]) {
        old[status] = await newUpload(status, `old-${status}.gpkg`);
        fresh[status] = await newUpload(status, `fresh-${status}.gpkg`);
      }
      const pending = await newUpload("pending", "pending.gpkg");
      const aborted = await newUpload("aborted", "aborted.gpkg");
      // The first look only writes down what it found.
      expect(await service.deleteUnused()).toBe(0);
      for (const id of Object.values(old)) await unusedFor(id, 31);
      for (const id of Object.values(fresh)) await unusedFor(id, 29);
      // Those never had a file to keep.
      await unusedFor(pending, 31);
      await unusedFor(aborted, 31);
      expect(await service.deleteUnused()).toBe(4);
      expect((await left()).sort()).toEqual([...Object.values(fresh), pending, aborted].sort());
      for (const status of Object.keys(old)) {
        expect(storage.objects.has(`uploads/${old[status]}/old-${status}.gpkg`)).toBe(false);
        expect(logged.join("\n")).toContain(
          `Deleted upload ${old[status]}: no layer had used it for 30 days.`,
        );
      }
      expect((await uploadRow(pending)).unused_since).toBeNull();
      expect((await uploadRow(aborted)).unused_since).toBeNull();
    });

    it("never deletes a file that a layer, a job, a schedule, an import of photos or the sample data needs", async () => {
      const service = withDays(30);
      const ofLayer = await newUpload("done", "layer.gpkg");
      const layer = await newLayer(ofLayer, "Roads");
      const ofJob = await newUpload("uploaded", "job.gpkg");
      await one(
        `insert into karta.jobs (type, status, payload, upload_id)
         values ('vector_ingest', 'queued', '{}', $1)`,
        [ofJob],
      );
      const ofSchedule = await newUpload("done", "schedule.gpkg");
      await one("update karta.uploads set schedule_layer_id = $2 where id = $1", [
        ofSchedule,
        layer,
      ]);
      const zip = await newUpload("done", "photos.zip");
      await one("update karta.uploads set for_attachments = true where id = $1", [zip]);
      const sample = await newUpload("done", "sample.gpkg");
      await one("update karta.uploads set sample = 'ready', uploaded_by = $2 where id = $1", [
        sample,
        admin.id,
      ]);
      const all = [ofLayer, ofJob, ofSchedule, zip, sample];
      // Even if the record said they were unused for long.
      for (const id of all) await unusedFor(id, 400);
      expect(await service.deleteUnused()).toBe(0);
      expect((await left()).sort()).toEqual([...all].sort());
      for (const id of all) expect((await uploadRow(id)).unused_since).toBeNull();
      expect(storage.objects.size).toBe(5);
    });

    it("counts from when the layer went or the last job of the file ended, not from the upload", async () => {
      const service = withDays(30);
      const id = await newUpload("done", "old.gpkg");
      const layer = await newLayer(id, "Roads");
      await one("update karta.uploads set created_at = now() - interval '900 days'");
      expect(await service.deleteUnused()).toBe(0);
      await registry.remove(layer, null);
      // Kept on purpose a moment ago: it has its days from now.
      expect(await service.deleteUnused()).toBe(0);
      expect((await uploadRow(id)).unused_since).not.toBeNull();
      await unusedFor(id, 31);
      // A load of it that failed again 3 days ago can still be retried.
      const failed = await newUpload("failed", "bad.gpkg");
      await unusedFor(failed, 31);
      const { id: job } = await one(
        `insert into karta.jobs (type, status, payload, upload_id)
         values ('vector_ingest', 'failed', '{}', $1) returning id`,
        [failed],
      );
      await age("jobs", job, 3 * 24 * 60);
      expect(await service.deleteUnused()).toBe(1);
      expect(await left()).toEqual([failed]);
      await age("jobs", job, 31 * 24 * 60);
      expect(await service.deleteUnused()).toBe(1);
      expect(await left()).toEqual([]);
    });

    it("spares a file that is needed again after the pass listed it, and one that storage refused", async () => {
      const service = withDays(30);
      const [first, retried, counted, refused] = [
        await newUpload("done", "first.gpkg"),
        await newUpload("failed", "retried.gpkg"),
        await newUpload("done", "counted.gpkg"),
        await newUpload("done", "refused.gpkg"),
      ] as [string, string, string, string];
      // The longest unused goes first.
      await unusedFor(first, 40);
      for (const id of [retried, counted, refused]) await unusedFor(id, 35);
      storage.beforeDelete = async (key) => {
        if (key.includes("refused")) throw new Error("storage is down");
        if (!key.includes("first")) return;
        // While the first file goes: someone retries a load, and another file's count begins anew.
        await one(
          `insert into karta.jobs (type, status, payload, upload_id)
           values ('vector_ingest', 'queued', '{}', $1)`,
          [retried],
        );
        await unusedFor(counted, 0);
      };
      expect(await service.deleteUnused()).toBe(1);
      expect((await left()).sort()).toEqual([retried, counted, refused].sort());
      expect(storage.objects.size).toBe(3);
      // Only a failure is worth a line.
      expect(logged.filter((line) => line.startsWith("Could not delete"))).toEqual([
        expect.stringContaining(`upload ${refused}`),
      ]);
      storage.beforeDelete = undefined;
      expect(await service.deleteUnused()).toBe(1);
      expect((await left()).sort()).toEqual([retried, counted].sort());
    });

    it("lists such files, with what they hold, and tells a person how much of theirs they are", async () => {
      const used = await newUpload("done", "used.gpkg");
      await newLayer(used, "Roads");
      const done = await newUpload("done", "left.gpkg");
      const failed = await newUpload("failed", "bad.gpkg");
      const aborted = await newUpload("aborted", "aborted.gpkg");
      await newUpload("pending", "pending.gpkg");
      await one("update karta.uploads set counts_for = $1", [admin.id]);
      const page = await uploads.list({ unused: true }, admin);
      expect(page.uploads.map((u) => u.id).sort()).toEqual([done, failed].sort());
      expect(page).toMatchObject({ total: 2, totalSize: 20 });
      expect(page.uploads.every((u) => u.inUse === null)).toBe(true);
      const others = await uploads.list({ unused: false }, admin);
      expect(others.total).toBe(3);
      // An aborted upload has no file.
      expect(others.totalSize).toBe(20);
      expect(others.uploads.map((u) => u.id)).toContain(aborted);
      expect((await uploads.list({}, admin)).totalSize).toBe(40);
    });
  });

  describe("the routes", () => {
    async function api() {
      const user = await one(
        `insert into karta.users (name, email, role) values ('Ada', $1, 'admin')
         returning id`,
        [`${randomUUID()}@example.test`],
      );
      const routes = new Hono<AuthEnv>();
      const service = createAuditService(db);
      routes.use(
        "*",
        auditTrail(service, (m) => logged.push(m)),
      );
      routes.route("/", layerRoutes(registry, undefined, undefined, undefined, uploads));
      routes.route("/", uploadRoutes(uploads));
      const call = asUser(testUser({ id: user.id }), routes);
      const events = async () =>
        (await service.list({ actor: [user.id] })).events.map(
          ({ action, entityType, entityId, title, details }) => ({
            action,
            entityType,
            entityId,
            title,
            details,
          }),
        );
      return { call, events };
    }

    it("deletes an upload, and the audit log names the file", async () => {
      const { call, events } = await api();
      const id = await newUpload();
      expect((await call(`/uploads/${id}`, "DELETE")).status).toBe(204);
      expect(await events()).toEqual([
        {
          action: "delete",
          entityType: "upload",
          entityId: id,
          title: "rivers.gpkg",
          details: null,
        },
      ]);
    });

    it("deletes a layer with its file; the audit log names both", async () => {
      const { call, events } = await api();
      const id = await newUpload();
      const layerId = await newLayer(id, "Roads");
      const answer = await call(
        `/layers/${layerId.toUpperCase()}?deleteUpload=${id.toUpperCase()}`,
        "DELETE",
      );
      expect(answer).toMatchObject({ status: 200, body: { uploadDeleted: true } });
      expectDocumented("deleteLayer", 200, answer.body);
      expect(await uploadRow(id)).toBeUndefined();
      expect(storage.objects.size).toBe(0);
      // The job that drops the table goes on without the upload.
      expect(queue.enqueued.map((e) => e.task)).toEqual(["drop_uploaded_table"]);
      const [event] = await events();
      expect(event).toMatchObject({
        action: "delete",
        entityType: "layer",
        title: "Roads",
        details: { upload: { id, filename: "rivers.gpkg", deleted: true } },
      });
    });

    it("refuses before deleting anything when another layer or a job uses the file", async () => {
      const { call } = await api();
      const id = await newUpload();
      const [roads, parks] = [await newLayer(id, "Roads"), await newLayer(id, "Parks")];
      const refused = await call(`/layers/${roads}?deleteUpload=${id}`, "DELETE");
      expect(refused).toMatchObject({
        status: 409,
        body: {
          error: "upload_in_use",
          message: "Another layer still uses this file.",
          layers: [{ id: parks, slug: "parks", title: "Parks" }],
        },
      });
      expect((await registry.get(roads)).id).toBe(roads);

      // The other layer goes without its file; then a job is in the way.
      expect((await call(`/layers/${parks}`, "DELETE")).status).toBe(200);
      expect((await uploadRow(id)).status).toBe("done");
      const job = await ingest(id);
      const busy = await call(`/layers/${roads}?deleteUpload=${id}`, "DELETE");
      expect(busy).toMatchObject({ status: 409, body: { error: "upload_in_use", layers: [] } });
      expect((await registry.get(roads)).id).toBe(roads);
      await jobs.cancel(job.id, "system");
      expect((await call(`/layers/${roads}?deleteUpload=${id}`, "DELETE")).body).toEqual({
        uploadDeleted: true,
      });
    });

    /** What the worker does at the end of a replace (D-116): the layer's upload and table change. */
    const replaceData = async (layerId: string, uploadId: string) => {
      const table = `made_${++tables}`;
      await testDb.query(
        "karta_worker",
        `create table karta_data.${table} (karta_fid bigint primary key, geom geometry(Point, 4326));
         grant select on karta_data.${table} to karta_app`,
      );
      await one("update karta.layers set upload_id = $2, source_table = $3 where id = $1", [
        layerId,
        uploadId,
        table,
      ]);
      return table;
    };

    it("deletes nothing when the data was replaced since the dialog named its file", async () => {
      const { call } = await api();
      const [shown, newer] = [await newUpload(), await newUpload()];
      const layerId = await newLayer(shown, "Roads");
      await replaceData(layerId, newer);
      const answer = await call(`/layers/${layerId}?deleteUpload=${shown}`, "DELETE");
      expect(answer).toMatchObject({ status: 409, body: { error: "upload_changed" } });
      expect((await registry.get(layerId)).uploadId).toBe(newer);
      expect(storage.objects.size).toBe(2);
      expect(queue.enqueued).toEqual([]);
    });

    it("deletes nothing when a replace commits between the check and the delete", async () => {
      const { call } = await api();
      const [shown, newer] = [await newUpload(), await newUpload()];
      const layerId = await newLayer(shown, "Roads");
      const checkUnused = uploads.checkUnused;
      let table = "";
      uploads.checkUnused = async (...args) => {
        const upload = await checkUnused(...args);
        table = await replaceData(layerId, newer);
        return upload;
      };
      const answer = await call(`/layers/${layerId}?deleteUpload=${shown}`, "DELETE");
      expect(answer).toMatchObject({ status: 409, body: { error: "upload_changed" } });
      expect((await registry.get(layerId)).uploadId).toBe(newer);
      expect(await uploadRow(shown)).toBeDefined();
      expect(await uploadRow(newer)).toBeDefined();
      // Deleting without a file drops the table the layer has now.
      expect((await call(`/layers/${layerId}`, "DELETE")).status).toBe(200);
      expect(queue.enqueued.map((e) => e.input.table)).toEqual([table]);
    });

    it("keeps the file and says so when storage fails after the layer is gone", async () => {
      const { call } = await api();
      const id = await newUpload();
      const layerId = await newLayer(id, "Roads");
      storage.beforeDelete = () => {
        throw new Error("storage is down");
      };
      const answer = await call(`/layers/${layerId}?deleteUpload=${id}`, "DELETE");
      expect(answer).toMatchObject({ status: 200, body: { uploadDeleted: false } });
      expect(await apiError(registry.get(layerId))).toBe("404 layer_not_found");
      expect((await uploadRow(id)).status).toBe("done");
      expect(logged.join("\n")).toContain("storage is down");
    });
  });
});
