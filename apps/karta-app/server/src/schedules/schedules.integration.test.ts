/**
 * Schedules over PostgreSQL (D-176): the API, and the runner with a real server
 * to fetch from. Hatchet's part is played by `replica` (D-185), the Python
 * worker's by updates of the job.
 */
import { randomUUID } from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createAuditService } from "../audit/service.js";
import type { CurrentUser } from "../auth/guard.js";
import { type TaskContext, TaskFailed, TaskTryAgain } from "../background/tasks.js";
import { createDb, type Db } from "../db/client.js";
import { setupDatabase } from "../db/setup.js";
import { parseAllowPrivate } from "../net/addresses.js";
import { createDownloader } from "../net/safe-fetch.js";
import { OutboundError } from "../net/types.js";
import { createSecretBox } from "../secrets.js";
import { addUploadLayer, givePermission, TEST_APP_URL, testApi } from "../testing/api.js";
import { addPerson, addTeam, type TestTeam } from "../testing/people.js";
import { adminUrl, createTestDatabase, type TestDatabase } from "../testing/pg.js";
import { installationUsed } from "../uploads/limit.js";
import { PART_SIZE } from "../uploads/service.js";
import {
  createScheduleRunner,
  MAX_RETRIES,
  type ScheduleRunner,
  type ScheduleRunnerOptions,
} from "./runner.js";
import { createScheduleService, type ScheduleFailure, type ScheduleJson } from "./service.js";

const SECRET = "Bearer s3cr3t-value";
const secrets = createSecretBox({ key: Buffer.alloc(32, 7) });

describe.skipIf(!adminUrl)("schedules (integration, D-176)", () => {
  let testDb: TestDatabase;
  let db: Db;
  let api: ReturnType<typeof testApi>;
  let planners: TestTeam;
  let admin: CurrentUser;
  let manager: CurrentUser;
  let server: http.Server;
  let base: string;
  let handler: http.RequestListener;
  let requests: http.IncomingMessage[] = [];
  let runners: { stop(): Promise<unknown> }[] = [];
  let logged: string[] = [];
  /** Lets go of what a test holds up, also when it fails: a runner waits for it to stop. */
  let letGo = () => {};
  /** The runs that a replica has started. */
  let taken = new Set<string>();

  const sql = async (text: string, params?: unknown[]) =>
    (await testDb.query("superuser", text, params)).rows;

  beforeAll(async () => {
    testDb = await createTestDatabase();
    await setupDatabase({
      migrationDatabaseUrl: testDb.urlFor("karta_owner"),
      dataSchema: "karta_data",
    });
    await sql(`create schema city;
      grant usage on schema city to karta_app;
      alter default privileges in schema city grant select on tables to karta_app;`);
    planners = await addTeam(testDb, "Planners");
    admin = await addPerson(testDb, "Ada", "admin");
    manager = await addPerson(testDb, "Mia", "publisher", [planners]);
    db = createDb(testDb.urlFor("karta_app"), "10s");
    server = http.createServer((req, res) => {
      requests.push(req);
      handler(req, res);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(async () => {
    server?.closeAllConnections();
    server?.close();
    await db?.$client.end();
    await testDb?.drop();
  });
  beforeEach(() => {
    api = testApi(db);
    taken = new Set();
    requests = [];
    logged = [];
    handler = (_, res) => res.writeHead(200, { "content-length": 7, etag: '"v1"' }).end("content");
  });
  afterEach(async () => {
    letGo();
    await Promise.all(runners.map((r) => r.stop()));
    runners = [];
    await sql("delete from karta.layer_schedules");
    // Nothing that a run logs may name the address, its query or the header.
    expect(logged.join("\n")).not.toMatch(/127\.0\.0\.1|token=|s3cr3t/);
  });

  function runner(options: Partial<ScheduleRunnerOptions> = {}): ScheduleRunner {
    const made = createScheduleRunner({
      db,
      queue: api.queue,
      hostKey: (host) => `hashed-${host.length}`,
      downloader: createDownloader({
        timeoutMs: 5000,
        maxBytes: 64 * 1024 * 1024,
        allowPrivate: parseAllowPrivate("127.0.0.1"),
      }),
      uploads: api.uploads,
      registry: api.registry,
      jobs: api.jobs,
      secrets,
      audit: createAuditService(db),
      log: (m) => logged.push(m),
      ...options,
    });
    runners.push(made);
    return made;
  }

  const context = (values: Partial<TaskContext> = {}): TaskContext => ({
    runId: "run-of-the-test",
    retries: 0,
    signal: new AbortController().signal,
    ...values,
  });
  /** The runs that rounds have sent to Hatchet, oldest first. */
  const sentRuns = () => api.queue.enqueued.filter((e) => e.task === "app_schedule_run");

  /** One replica as Hatchet drives it: rounds all the time, and each run at once, tried again without a pause. */
  function run(options: Partial<ScheduleRunnerOptions> = {}): { stop(): Promise<void> } {
    const made = runner(options);
    const work = new Set<Promise<void>>();
    let stopped = false;
    const start = async (input: Record<string, unknown>, runId: string) => {
      for (let retries = 0; ; retries++) {
        try {
          await made.run(input, context({ runId, retries }));
          return;
        } catch (e) {
          if (e instanceof TaskFailed || retries === MAX_RETRIES) return;
        }
      }
    };
    const loop = (async () => {
      while (!stopped) {
        await made.round().catch((e: unknown) => logged.push(`a round failed: ${String(e)}`));
        for (const sent of sentRuns()) {
          if (taken.has(sent.runId)) continue;
          taken.add(sent.runId);
          const done: Promise<void> = start(sent.input, sent.runId).finally(() =>
            work.delete(done),
          );
          work.add(done);
        }
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
    })();
    const replica = {
      async stop() {
        stopped = true;
        await made.stop();
        await loop;
        await Promise.all(work);
      },
    };
    runners.push(replica);
    return replica;
  }

  async function newLayer(): Promise<string> {
    const uploadId = randomUUID();
    await sql(
      `insert into karta.uploads (id, storage_key, filename, size, content_type, status, team_id)
       values ($1, $2, 'first.geojson', 7, 'application/geo+json', 'done', $3)`,
      [uploadId, `uploads/${uploadId}/first.geojson`, planners.id],
    );
    const { id } = await addUploadLayer(testDb, { id: uploadId });
    await givePermission(testDb, planners.id, id, ["read", "manage"]);
    return id;
  }

  /** A schedule that an admin has set, due now. */
  async function newSchedule(
    layerId: string,
    values: Record<string, unknown> = {},
    path = "/data.geojson?token=hidden",
  ): Promise<void> {
    const all = {
      layer_id: layerId,
      url: base + path,
      every: "day",
      address_by_admin: true,
      next_run_at: new Date(Date.now() - 3 * 86_400_000),
      set_by: admin.id,
      ...values,
    };
    const names = Object.keys(all);
    await sql(
      `insert into karta.layer_schedules (${names.join(", ")})
       values (${names.map((_, i) => `$${i + 1}`).join(", ")})`,
      Object.values(all),
    );
  }

  async function publish(layerId: string): Promise<void> {
    const id = randomUUID();
    await sql(
      `insert into karta.builds (id, layer_id, format, storage_key, size, min_zoom, max_zoom)
       values ($1, $2, 'pmtiles', $3, 1, 0, 9)`,
      [id, layerId, `builds/${id}`],
    );
    await sql("update karta.layers set mode = 'published', current_build_id = $1 where id = $2", [
      id,
      layerId,
    ]);
  }

  const row = async (layerId: string) =>
    (await sql("select * from karta.layer_schedules where layer_id = $1", [layerId]))[0];

  async function until<T>(what: string, probe: () => Promise<T | false | undefined>): Promise<T> {
    for (let i = 0; i < 300; i++) {
      const value = await probe();
      if (value) return value;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error(`never: ${what}\n${[...new Set(logged)].join("\n")}`);
  }
  const ended = (layerId: string) =>
    until("the run ends", async () => {
      const r = await row(layerId);
      return r?.last_status !== null && r?.last_status !== "running" && r;
    });
  const withJob = (layerId: string) =>
    until("the run has a job", async () => {
      const r = await row(layerId);
      return r?.job_id !== null && r;
    });

  /** What the worker does with the job of a replace. */
  async function work(jobId: string, status = "succeeded", error: string | null = null) {
    const [job] = await sql(
      `update karta.jobs set status = $2::karta.job_status, error = $3, finished_at = now()
       where id = $1 returning *`,
      [jobId, status, error],
    );
    if (status === "succeeded" && job.upload_id) {
      await sql("update karta.layers set upload_id = $1 where id = $2", [
        job.upload_id,
        job.layer_id,
      ]);
      await sql("update karta.uploads set status = 'done' where id = $1", [job.upload_id]);
    }
    return job;
  }

  async function ask<T = { schedule: ScheduleJson }>(
    user: CurrentUser,
    method: string,
    path: string,
    body?: unknown,
  ): Promise<{ status: number; text: string; json: T & { error?: string } }> {
    const res = await api.app.request(`/api${path}`, {
      method,
      headers: {
        "x-test-user": user.id,
        origin: TEST_APP_URL,
        "content-type": "application/json",
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await res.text();
    return { status: res.status, text, json: text ? JSON.parse(text) : undefined };
  }
  const put = (user: CurrentUser, layerId: string, body: Record<string, unknown>) =>
    ask(user, "PUT", `/layers/${layerId}/schedule`, { every: "day", ...body });

  describe("the storage limit of who set it (D-196)", () => {
    const REFUSED = /^The file does not fit in the storage of the person who set this schedule\./;
    const countsFor = async (layerId: string) =>
      sql(
        `select counts_for, status, size::integer from karta.uploads
         where schedule_layer_id = $1 order by created_at`,
        [layerId],
      );
    const usedBy = async (user: CurrentUser) =>
      (await ask<{ used: number }>(user, "GET", "/me/storage")).json.used;

    beforeEach(() => sql("delete from karta.uploads where counts_for is not null"));

    it("counts the file for them, and fails a run that goes over, once", async () => {
      api = testApi(db, { userStorageMaxBytes: 10 });
      const [first, second] = [await newLayer(), await newLayer()];
      await newSchedule(first, { set_by: manager.id });
      run();
      await work((await withJob(first)).job_id);
      expect((await ended(first)).last_status).toBe("ok");
      expect(await countsFor(first)).toEqual([{ counts_for: manager.id, status: "done", size: 7 }]);
      expect(await usedBy(manager)).toBe(7);

      const stored = api.storage.objects.size;
      await newSchedule(second, { set_by: manager.id });
      const failed = await ended(second);
      expect(failed).toMatchObject({ last_status: "failed", failures: 1 });
      expect(failed.last_error).toMatch(REFUSED);
      expect(requests).toHaveLength(2);
      expect(await countsFor(second)).toEqual([]);
      expect(api.storage.objects.size).toBe(stored);
    });

    it("fails a run that goes over the installation's limit, whoever set it (D-263)", async () => {
      // Only the schedules of this test fetch files while it counts.
      await sql("update karta.layer_schedules set enabled = false, run_requested_at = null");
      const [first, second, third] = [await newLayer(), await newLayer(), await newLayer()];
      const stored = await installationUsed(db);
      api = testApi(db, { storageMaxBytes: stored + 10 });
      await newSchedule(first);
      run();
      await work((await withJob(first)).job_id);
      expect((await ended(first)).last_status).toBe("ok");
      expect(await installationUsed(db)).toBe(stored + 7);
      // An admin's schedule, and one that nobody is left of.
      for (const [layer, values] of [
        [second, {}],
        [third, { set_by: null }],
      ] as const) {
        await newSchedule(layer, values);
        const failed = await ended(layer);
        expect(failed).toMatchObject({ last_status: "failed", failures: 1 });
        expect(failed.last_error).toMatch(
          /^The file does not fit: the installation has 3 B of storage left of /,
        );
        expect(await countsFor(layer)).toEqual([]);
      }
      expect(await installationUsed(db)).toBe(stored + 7);
    });

    it("has none when an admin set it, or nobody is left who did", async () => {
      api = testApi(db, { userStorageMaxBytes: 1 });
      const [byAdmin, byNobody] = [await newLayer(), await newLayer()];
      await newSchedule(byAdmin);
      await newSchedule(byNobody, { set_by: null });
      run();
      await withJob(byAdmin);
      await withJob(byNobody);
      expect((await countsFor(byAdmin))[0].counts_for).toBe(admin.id);
      expect((await countsFor(byNobody))[0].counts_for).toBeNull();
    });

    it("stops the download as soon as it is too much", async () => {
      api = testApi(db, { userStorageMaxBytes: 1024 * 1024 });
      let sent = 0;
      let closed = false;
      handler = (_, res) => {
        res.writeHead(200, { "content-length": 60 * 1024 * 1024 });
        const more = () => {
          if (closed) return;
          sent += 64 * 1024;
          if (res.write(Buffer.alloc(64 * 1024))) setImmediate(more);
          else res.once("drain", more);
        };
        res.on("close", () => {
          closed = true;
        });
        more();
      };
      const id = await newLayer();
      await newSchedule(id, { set_by: manager.id });
      run();
      expect((await ended(id)).last_error).toMatch(REFUSED);
      await until("the connection is closed", async () => closed);
      expect(sent).toBeLessThan(30 * 1024 * 1024);
      expect(await countsFor(id)).toEqual([]);
    });

    it("looks again when the file is there: the room may have gone meanwhile", async () => {
      api = testApi(db, { userStorageMaxBytes: PART_SIZE * 3 });
      handler = (_, res) => {
        res.writeHead(200, { "content-length": PART_SIZE * 2 + 10 });
        res.write(Buffer.alloc(PART_SIZE * 2 + 5));
        letGo = () => res.end(Buffer.alloc(5));
      };
      const id = await newLayer();
      await newSchedule(id, { set_by: manager.id });
      run();
      await until("the first part is stored", async () => (await countsFor(id)).length > 0);
      const other = await ask(manager, "POST", "/uploads", {
        filename: "x.geojson",
        size: PART_SIZE,
        contentType: "",
        teamId: planners.id,
      });
      expect(other.status).toBe(201);
      letGo();
      expect((await ended(id)).last_error).toMatch(REFUSED);
      expect(await countsFor(id)).toMatchObject([{ status: "aborted" }]);
      expect(api.storage.multipart.size).toBe(0);
      expect(await usedBy(manager)).toBe(PART_SIZE);
    });
  });

  describe("a run", () => {
    it("stores the file and replaces the data as the system, keeping row rules", async () => {
      const id = await newLayer();
      await newSchedule(id, {
        header_name: "Authorization",
        secret_ciphertext: secrets.encrypt(SECRET),
      });
      run();
      const running = await withJob(id);
      expect(running.last_status).toBe("running");
      expect(running.next_run_at.getTime()).toBeGreaterThan(Date.now());
      const [job] = await sql("select * from karta.jobs where id = $1", [running.job_id]);
      const [layer] = await sql("select slug, title from karta.layers where id = $1", [id]);
      const [upload] = await sql("select * from karta.uploads where id = $1", [job.upload_id]);
      expect(job).toMatchObject({ type: "vector_ingest", layer_id: id, created_by: null });
      expect(job.payload).toEqual({
        job_id: job.id,
        upload_id: upload.id,
        layer_id: id,
        keep_row_rules: true,
        refuse_empty: true,
      });
      expect(upload).toMatchObject({
        status: "uploaded",
        filename: `${layer.slug}.geojson`,
        size: "7",
        team_id: planners.id,
        uploaded_by: null,
      });
      expect(Buffer.from(api.storage.bodies.get(upload.storage_key) ?? []).toString()).toBe(
        "content",
      );
      expect(requests[0]?.headers.authorization).toBe(SECRET);
      await until("it is enqueued", async () =>
        api.queue.enqueued.some((e) => e.task === "vector_ingest"),
      );

      await work(job.id);
      const done = await ended(id);
      expect(done).toMatchObject({ last_status: "ok", failures: 0, run_id: null, etag: '"v1"' });
      expect(done.last_ended_at).not.toBeNull();
      // One run missed for three days is one run.
      expect(requests).toHaveLength(1);

      const [entry] = await until("it is in the audit log", async () => {
        const found = await sql("select * from karta.audit_events where entity_id = $1", [id]);
        return found.length > 0 && found;
      });
      expect(entry).toMatchObject({
        actor_id: null,
        actor_label: "Schedule",
        action: "scheduled_refresh",
        title: layer.title,
        details: { setBy: { id: admin.id, name: "Ada" }, jobId: job.id },
      });
      expect(JSON.stringify(entry)).not.toMatch(/127\.0\.0\.1|token|s3cr3t/);
    });

    it("does nothing for an unchanged file: by its ETag, then by its content", async () => {
      const id = await newLayer();
      await newSchedule(id);
      run();
      await work((await withJob(id)).job_id);
      await ended(id);
      const again = async () => {
        await sql(
          "update karta.layer_schedules set next_run_at = now() - interval '1 s', last_status = null where layer_id = $1",
          [id],
        );
        return ended(id);
      };
      handler = (req, res) => {
        expect(req.headers["if-none-match"]).toBe('"v1"');
        res.writeHead(304).end();
      };
      expect(await again()).toMatchObject({ last_status: "unchanged", job_id: null });
      handler = (_, res) =>
        res.writeHead(200, { "content-length": 7, etag: '"v2"' }).end("content");
      expect(await again()).toMatchObject({ last_status: "unchanged", etag: '"v2"' });
      expect(await sql("select 1 from karta.jobs where layer_id = $1", [id])).toHaveLength(1);
      // Its upload, and the first one.
      expect(api.storage.objects.size).toBe(1);

      // Someone replaced the data by hand: the same file is news again.
      const other = randomUUID();
      await sql(
        `insert into karta.uploads (id, storage_key, filename, size, content_type, status)
         values ($1, $2, 'b.geojson', 1, 'x', 'done')`,
        [other, `uploads/${other}/b.geojson`],
      );
      await sql("update karta.layers set upload_id = $1 where id = $2", [other, id]);
      handler = (req, res) => {
        expect(req.headers["if-none-match"]).toBeUndefined();
        res.writeHead(200, { "content-length": 7 }).end("content");
      };
      await sql("update karta.layer_schedules set next_run_at = now() where layer_id = $1", [id]);
      const { job_id } = await withJob(id);
      await work(job_id, "failed", "The file is broken.");
      expect(await ended(id)).toMatchObject({ last_status: "failed", failures: 1 });
      // Its team doesn't have the layer's file any more: admins only.
      const [upload] = await sql(
        "select team_id from karta.uploads u join karta.jobs j on j.upload_id = u.id where j.id = $1",
        [job_id],
      );
      expect(upload.team_id).toBeNull();
    });

    it("sends a large file in parts, and leaves nothing of an unchanged one", async () => {
      const id = await newLayer();
      const file = Buffer.alloc(PART_SIZE + 10, 5);
      handler = (_, res) => res.writeHead(200, { "content-length": file.length }).end(file);
      await newSchedule(id);
      run();
      const { job_id, content_sha256 } = await withJob(id);
      expect(api.storage.completed[0]?.parts).toHaveLength(2);
      const [upload] = await sql(
        "select u.* from karta.uploads u join karta.jobs j on j.upload_id = u.id where j.id = $1",
        [job_id],
      );
      expect(upload).toMatchObject({ size: String(file.length), multipart_upload_id: null });
      expect(api.storage.bodies.get(upload.storage_key)?.length).toBe(file.length);
      await work(job_id);
      await ended(id);
      const count = async () => (await sql("select count(*)::int as n from karta.uploads"))[0].n;
      const before = await count();
      await sql(
        "update karta.layer_schedules set next_run_at = now(), last_status = null where layer_id = $1",
        [id],
      );
      expect(await ended(id)).toMatchObject({ last_status: "unchanged", content_sha256 });
      expect(await count()).toBe(before);
      expect(api.storage.multipart.size).toBe(0);
    });

    it("never records a file that is cut short, a web page or of another kind", async () => {
      const cases: [http.RequestListener, string, RegExp][] = [
        [
          (_, res) => {
            res.writeHead(200, { "content-length": 100 });
            res.write("half", () => res.destroy());
          },
          "/a.geojson?token=x",
          /connection broke/,
        ],
        [
          (_, res) => {
            res.writeHead(200, { "content-length": PART_SIZE * 2 });
            res.write(Buffer.alloc(PART_SIZE + 5), () => setTimeout(() => res.destroy(), 100));
          },
          "/a.geojson",
          /connection broke/,
        ],
        [
          (_, res) => res.writeHead(200, { "content-type": "text/html" }).end("<html>"),
          "/a.geojson",
          /web page/,
        ],
        [(_, res) => res.end("tif"), "/a.tif", /raster/],
        [(_, res) => res.writeHead(200, { "content-length": 0 }).end(), "/a.csv", /empty/],
        [(_, res) => res.writeHead(500).end(), "/a.csv", /status 500/],
      ];
      run();
      for (const [answer, path, message] of cases) {
        const id = await newLayer();
        handler = answer;
        await newSchedule(id, {}, path);
        const failed = await ended(id);
        expect(failed, path).toMatchObject({ last_status: "failed", failures: 1, job_id: null });
        expect(failed.last_error).toMatch(message);
        expect(failed.last_error).not.toMatch(/127\.0\.0\.1|token/);
        expect(await sql("select 1 from karta.jobs where layer_id = $1", [id])).toEqual([]);
      }
      expect(api.storage.objects.size).toBe(0);
      expect(api.storage.multipart.size).toBe(0);
    });

    it("keeps the choices of the person who loaded the file", async () => {
      const id = await newLayer();
      const [{ upload_id }] = await sql("select upload_id from karta.layers where id = $1", [id]);
      await sql("update karta.uploads set filename = 'a.csv' where id = $1", [upload_id]);
      await sql(
        `insert into karta.jobs (type, status, upload_id, layer_id, payload)
         values ('vector_ingest', 'succeeded', $1, $2, '{"source_srid": 3857}')`,
        [upload_id, id],
      );
      await newSchedule(id, {}, "/a.csv");
      run();
      const [job] = await sql("select payload from karta.jobs where id = $1", [
        (await withJob(id)).job_id,
      ]);
      expect(job.payload.source_srid).toBe(3857);
    });

    it("follows its job: failed counts, cancelled doesn't", async () => {
      const id = await newLayer();
      await newSchedule(id, { failures: 3 });
      run();
      await work((await withJob(id)).job_id, "cancelled");
      expect(await ended(id)).toMatchObject({ last_status: "cancelled", failures: 3 });
      await sql(
        "update karta.layer_schedules set next_run_at = now(), job_id = null where layer_id = $1",
        [id],
      );
      await work((await withJob(id)).job_id, "failed", "The file is broken.");
      expect(
        await until("it fails", async () => {
          const r = await row(id);
          return r.last_status === "failed" && r;
        }),
      ).toMatchObject({ failures: 4, last_error: "The file is broken.", enabled: true });
    });

    it("stops after ten failures, and goes on when a run asked for works", async () => {
      const id = await newLayer();
      handler = (_, res) => res.writeHead(404).end();
      await newSchedule(id, { failures: 9 });
      run();
      expect(await ended(id)).toMatchObject({ enabled: false, failures: 10, next_run_at: null });
      const entry = await until(
        "the stop is recorded",
        async () =>
          (await sql("select details from karta.audit_events where entity_id = $1", [id]))[0],
      );
      expect(entry.details).toMatchObject({ failures: 10 });
      const { json } = await ask(manager, "GET", `/layers/${id}/schedule`);
      expect(json.schedule).toMatchObject({ enabled: false, stopped: true, jobId: null });

      handler = (_, res) => res.writeHead(200, { "content-length": 7 }).end("content");
      expect((await ask(manager, "POST", `/layers/${id}/schedule/run`)).status).toBe(202);
      await work((await withJob(id)).job_id);
      await until("it is on again", async () => (await row(id)).enabled);
      expect(await row(id)).toMatchObject({ failures: 0, last_status: "ok" });
      expect((await row(id)).next_run_at).not.toBeNull();
    });

    it("never reaches a private host for an address that no admin set", async () => {
      const id = await newLayer();
      await newSchedule(id, { address_by_admin: false });
      const off = await newLayer();
      await newSchedule(off);
      run();
      expect(await ended(id)).toMatchObject({ last_status: "failed" });
      // The other one, which an admin set, was asked.
      await withJob(off);
      expect(requests).toHaveLength(1);
      // An admin's only while the operator's list has the host.
      await Promise.all(runners.map((r) => r.stop()));
      requests = [];
      const third = await newLayer();
      await newSchedule(third);
      run({
        downloader: createDownloader({
          timeoutMs: 1000,
          maxBytes: 1000,
          allowPrivate: parseAllowPrivate("10.0.0.1"),
        }),
      });
      expect(await ended(third)).toMatchObject({ last_status: "failed" });
      expect(requests).toHaveLength(0);
    });

    it("waits for a replace that is going on", async () => {
      const id = await newLayer();
      const [job] = await sql(
        `insert into karta.jobs (type, status, layer_id, payload)
         values ('vector_ingest', 'running', $1, '{}') returning id`,
        [id],
      );
      await newSchedule(id);
      run();
      await new Promise((resolve) => setTimeout(resolve, 150));
      expect(requests).toHaveLength(0);
      await sql("update karta.jobs set status = 'succeeded' where id = $1", [job.id]);
      await withJob(id);
    });

    it("keeps the present file and the one before, and never deletes a person's", async () => {
      const id = await newLayer();
      const [{ upload_id: first }] = await sql("select upload_id from karta.layers where id = $1", [
        id,
      ]);
      // Two that a run could be mistaken for: their person's account is gone.
      const theirs = await newLayer();
      const [{ upload_id: shared }] = await sql(
        "select upload_id from karta.layers where id = $1",
        [theirs],
      );
      // `load` makes it due.
      await newSchedule(id, { next_run_at: null });
      run();
      let n = 0;
      handler = (_, res) => {
        const body = `file ${++n}`;
        res.writeHead(200, { "content-length": body.length }).end(body);
      };
      const load = async (status = "succeeded"): Promise<string> => {
        await sql(
          `update karta.layer_schedules set next_run_at = now() - interval '1 s', last_status = null,
             job_id = null where layer_id = $1`,
          [id],
        );
        const job = await work(
          (await withJob(id)).job_id,
          status,
          status === "failed" ? "Bad." : null,
        );
        await ended(id);
        return job.upload_id;
      };
      const left = async () =>
        (await sql("select id from karta.uploads where schedule_layer_id = $1", [id])).map(
          (u) => u.id,
        );
      const leaves = (ids: string[]) =>
        until("the old files are gone", async () => {
          const now = await left();
          return now.length === ids.length && ids.every((i) => now.includes(i));
        });

      const a = await load();
      const b = await load();
      await leaves([a, b]);
      const bad = await load("failed");
      // A failure deletes nothing.
      await leaves([a, b, bad]);
      const c = await load();
      await leaves([b, c]);
      // Of the storage too.
      expect([...api.storage.objects.keys()].map((k) => k.split("/")[1]).sort()).toEqual(
        [b, c].sort(),
      );
      // Another layer was made from the one that would go next.
      await sql("update karta.layers set upload_id = $1 where id = $2", [b, theirs]);
      const d = await load();
      const e = await load();
      await leaves([b, d, e]);
      const others = await sql("select id from karta.uploads where id = any($1)", [
        [first, shared],
      ]);
      expect(others).toHaveLength(2);
    });

    it("tries again after the next run when storage fails, and the run stays good", async () => {
      const id = await newLayer();
      await newSchedule(id);
      const old = [randomUUID(), randomUUID(), randomUUID()];
      for (const [i, o] of old.entries()) {
        await sql(
          `insert into karta.uploads (id, storage_key, filename, size, content_type, status,
             schedule_layer_id, created_at)
           values ($1, $2, 'a.geojson', 1, 'x', 'failed', $3, now() - $4 * interval '1 day')`,
          [o, `uploads/${o}/a.geojson`, id, i + 1],
        );
      }
      const remove = api.storage.delete;
      let tried = 0;
      api.storage.delete = async () => {
        tried++;
        throw new Error("storage is down");
      };
      run();
      await work((await withJob(id)).job_id);
      expect(await ended(id)).toMatchObject({ last_status: "ok", failures: 0 });
      await until("all three are tried", async () => tried === 3);
      const count = async () =>
        (await sql("select 1 from karta.uploads where id = any($1)", [old])).length;
      expect(await count()).toBe(3);
      api.storage.delete = remove;
      // An unchanged file is a run that works too.
      await sql(
        "update karta.layer_schedules set next_run_at = now(), last_status = null where layer_id = $1",
        [id],
      );
      expect(await ended(id)).toMatchObject({ last_status: "unchanged" });
      await until("they are gone", async () => (await count()) === 0);
    });

    it("ends with the build of a published layer, and builds again after one that failed", async () => {
      const id = await newLayer();
      await publish(id);
      await newSchedule(id);
      run();
      const next = () =>
        sql(
          `update karta.layer_schedules set next_run_at = now(), last_status = null, job_id = null
           where layer_id = $1`,
          [id],
        );
      /** The worker ends the replace and records the build, in one transaction. */
      const replaced = async (jobId: string) => {
        const buildId = randomUUID();
        await sql(
          `insert into karta.jobs (id, type, status, layer_id, payload)
           values ($1, 'vector_tile_build', 'queued', $2, '{}')`,
          [buildId, id],
        );
        await sql("update karta.jobs set result = $1 where id = $2", [
          JSON.stringify({ rebuild_job_id: buildId }),
          jobId,
        ]);
        await work(jobId);
        await until("it follows the build", async () => (await row(id)).job_id === buildId);
        expect(await row(id)).toMatchObject({ last_status: "running", last_ended_at: null });
        return buildId;
      };
      const build = await replaced((await withJob(id)).job_id);
      await work(build, "failed", "tippecanoe broke.");
      const failed = await ended(id);
      expect(failed).toMatchObject({ last_status: "failed", failures: 1 });
      expect(failed.last_error).toMatch(/^The new data is loaded.*tippecanoe broke\.$/);

      // The file is the same, but the public tiles are old.
      for (const [status, outcome] of [
        ["cancelled", "cancelled"],
        ["succeeded", "ok"],
      ] as const) {
        await next();
        const { job_id } = await withJob(id);
        const [job] = await sql("select * from karta.jobs where id = $1", [job_id]);
        expect(job).toMatchObject({ type: "vector_tile_build", payload: { max_zoom: 9 } });
        await work(job_id, status);
        expect((await ended(id)).last_status).toBe(outcome);
      }
      await next();
      expect(await ended(id)).toMatchObject({ last_status: "unchanged", job_id: null });
    });

    it("tells Hatchet the ids, who set it and a hash of the host, and nothing else", async () => {
      const [id, table] = [await newLayer(), await newLayer()];
      await newSchedule(id, { set_by: null });
      await newSchedule(table, { url: null, set_by: manager.id });
      await runner().round();
      const [first, second] = await Promise.all([row(id), row(table)]);
      expect(sentRuns()).toHaveLength(2);
      for (const [r, host, person] of [
        // Of nobody, once who set it was deleted: all of those share one place.
        [first, "hashed-9", "nobody"],
        [second, second.run_id, manager.id],
      ]) {
        const sent = sentRuns().find((e) => e.input.layer_id === r.layer_id);
        expect(sent?.input).toEqual({ layer_id: r.layer_id, run_id: r.run_id });
        expect(sent?.metadata).toEqual({ host, person });
        expect(r).toMatchObject({ hatchet_run_id: sent?.runId, run_token: null });
      }
      expect(JSON.stringify(api.queue.enqueued)).not.toMatch(/127\.0\.0\.1|token=/);
      expect(requests).toHaveLength(0);
    });

    it("refuses a public name that now leads to a host on the operator's list", async () => {
      const id = await newLayer();
      const { port } = new URL(base);
      const url = `http://data.example:${port}/a.geojson`;
      // Set by an admin through the API, while the name was public.
      expect((await put(admin, id, { url })).status).toBe(200);
      await sql("update karta.layer_schedules set next_run_at = now() where layer_id = $1", [id]);
      run({
        downloader: createDownloader(
          { timeoutMs: 1000, maxBytes: 1000, allowPrivate: parseAllowPrivate("127.0.0.1") },
          { lookup: async () => [{ address: "127.0.0.1", family: 4 }] },
        ),
      });
      expect(await ended(id)).toMatchObject({ last_status: "failed" });
      expect(requests).toHaveLength(0);
    });

    it("leaves no file behind when the layer or its schedule is gone", async () => {
      const file = async (layerId: string | null, status = "done", days = 1) => {
        const id = randomUUID();
        await sql(
          `insert into karta.uploads (id, storage_key, filename, size, content_type, status,
             schedule_layer_id, created_at)
           values ($1, $2, 'a.geojson', 1, 'x', $3, $4, now() - $5 * interval '1 day')`,
          [id, `uploads/${id}/a.geojson`, status, layerId, days],
        );
        api.storage.objects.set(`uploads/${id}/a.geojson`, 1);
        return id;
      };
      // Those of the tests before.
      await api.uploads.deleteLeftScheduled();
      const [scheduled, off] = [await newLayer(), await newLayer()];
      await newSchedule(scheduled, { next_run_at: null });
      const kept = [await file(scheduled), await file(null)];
      const current = await file(off);
      await sql("update karta.layers set upload_id = $1 where id = $2", [current, off]);
      const loading = await file(off, "processing");
      await sql(
        `insert into karta.jobs (type, status, layer_id, upload_id, payload)
         values ('vector_ingest', 'running', $1, $2, '{}')`,
        [off, loading],
      );
      const pending = await file(off, "pending");
      const gone = [await file(off), await file(off, "failed"), await file(randomUUID())];
      expect(await api.uploads.deleteLeftScheduled()).toBe(3);
      const left = async (ids: string[]) =>
        (await sql("select id from karta.uploads where id = any($1)", [ids])).length;
      expect(await left(gone)).toBe(0);
      expect(await left([...kept, current, loading, pending])).toBe(5);
      expect(gone.some((id) => api.storage.objects.has(`uploads/${id}/a.geojson`))).toBe(false);
      await sql("update karta.jobs set status = 'failed' where upload_id = $1", [loading]);
      expect(await api.uploads.deleteLeftScheduled()).toBe(1);
      await sql("delete from karta.uploads where id = any($1)", [[...kept, pending]]);
    });

    it("keeps the file when the layer is deleted without it", async () => {
      const id = await newLayer();
      const file = randomUUID();
      await sql(
        `insert into karta.uploads (id, storage_key, filename, size, content_type, status, schedule_layer_id)
         values ($1, $2, 'a.geojson', 1, 'x', 'done', $3)`,
        [file, `uploads/${file}/a.geojson`, id],
      );
      await sql("update karta.layers set upload_id = $1 where id = $2", [file, id]);
      await newSchedule(id, { next_run_at: null });
      await api.registry.remove(id, null);
      await sql("update karta.jobs set status = 'succeeded' where upload_id = $1", [file]);
      expect(await api.uploads.deleteLeftScheduled()).toBe(0);
      expect(
        await sql("select schedule_layer_id from karta.uploads where id = $1", [file]),
      ).toEqual([{ schedule_layer_id: null }]);
    });

    it("goes on after the person who set it is gone", async () => {
      const id = await newLayer();
      const gone = await addPerson(testDb, `Gus${randomUUID()}`, "admin");
      await newSchedule(id, { set_by: gone.id });
      await sql("delete from karta.users where id = $1", [gone.id]);
      run();
      await withJob(id);
    });
  });

  describe("a registered table", () => {
    const table = `roads_${randomUUID().slice(0, 8)}`;
    async function registered(): Promise<string> {
      await sql(`drop table if exists city.${table};
        create table city.${table} (id integer primary key, name text, geom geometry(Point, 4326));`);
      await sql("delete from karta.layers where source_table = $1", [table]);
      const layer = await api.registry.registerTable({ schema: "city", table });
      return layer.id;
    }
    const revision = async (id: string) =>
      Number((await sql("select revision from karta.layers where id = $1", [id]))[0].revision);

    it("is refreshed where it is, and built again only when published", async () => {
      const id = await registered();
      const before = await revision(id);
      await newSchedule(id, { url: null });
      run();
      expect(await ended(id)).toMatchObject({ last_status: "ok", job_id: null });
      expect(await revision(id)).toBe(before + 1);
      expect(requests).toHaveLength(0);

      const [build] = await sql(
        `insert into karta.builds (id, layer_id, format, storage_key, size, min_zoom, max_zoom)
         values (gen_random_uuid(), $1, 'pmtiles', $2, 1, 0, 9) returning id`,
        [id, `builds/${randomUUID()}`],
      );
      await sql("update karta.layers set mode = 'published', current_build_id = $1 where id = $2", [
        build.id,
        id,
      ]);
      await sql("update karta.layer_schedules set next_run_at = now() where layer_id = $1", [id]);
      const { job_id } = await withJob(id);
      const [job] = await sql("select * from karta.jobs where id = $1", [job_id]);
      expect(job).toMatchObject({ type: "vector_tile_build", payload: { max_zoom: 9 } });
      await work(job_id);
      await until("it is ok", async () => (await row(id)).run_id === null);
    });

    it("records its end with the refresh: a crash right after it changes nothing", async () => {
      const id = await registered();
      const before = await revision(id);
      await newSchedule(id, { url: null });
      let crashed = 0;
      const registry = {
        ...api.registry,
        // The process is gone as soon as the refresh is committed.
        refresh: async (...args: Parameters<typeof api.registry.refresh>) => {
          await api.registry.refresh(...args);
          crashed++;
          return new Promise<never>((_, reject) => {
            letGo = () => reject(new Error("The end of the test."));
          });
        },
      };
      const stopped = async () => {
        letGo();
        await Promise.all(runners.map((r) => r.stop()));
      };
      run({ registry });
      await until("it crashes", async () => crashed === 1);
      expect(await row(id)).toMatchObject({ last_status: "ok", run_id: null, failures: 0 });
      expect(await revision(id)).toBe(before + 1);

      await stopped();
      await publish(id);
      await sql("update karta.layer_schedules set next_run_at = now() where layer_id = $1", [id]);
      run({ registry });
      await until("it crashes again", async () => crashed === 2);
      const { job_id, last_status } = await row(id);
      expect(last_status).toBe("running");
      await work(job_id, "failed", "Broken.");
      await stopped();
      run();
      expect(await ended(id)).toMatchObject({ last_status: "failed", failures: 1 });
    });

    it("fails rather than drop a row rule, and names no team", async () => {
      const id = await registered();
      await givePermission(testDb, planners.id, id, ["read"], {
        attr: "name",
        op: "eq",
        value: "A",
      });
      await sql(`alter table city.${table} drop column name`);
      const before = await revision(id);
      await newSchedule(id, { url: null });
      run();
      const failed = await ended(id);
      expect(failed.last_status).toBe("failed");
      expect(failed.last_error).toMatch(/row rule/);
      expect(failed.last_error).not.toContain("Planners");
      expect(await revision(id)).toBe(before);
      expect(await sql("select 1 from karta.permissions where layer_id = $1", [id])).toHaveLength(
        1,
      );
    });
  });

  describe("two replicas, and those that die", () => {
    it("runs each schedule once, also when two rounds meet", async () => {
      const ids = await Promise.all([1, 2, 3, 4].map(newLayer));
      for (const id of ids) await newSchedule(id);
      run();
      run();
      for (const id of ids) await withJob(id);
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(requests).toHaveLength(4);
      for (const id of ids) {
        expect(await sql("select 1 from karta.jobs where layer_id = $1", [id])).toHaveLength(1);
      }
    });

    it("counts a failure once when two rounds settle the same run", async () => {
      const ids = await Promise.all([1, 2, 3, 4].map(newLayer));
      for (const id of ids) await newSchedule(id);
      const replica = run();
      for (const id of ids) await withJob(id);
      await replica.stop();
      for (const id of ids) await work((await row(id)).job_id, "failed", "Not a GeoJSON file.");
      await Promise.all([runner().round(), runner().round(), runner().round()]);
      for (const id of ids) {
        expect(await row(id)).toMatchObject({ run_id: null, last_status: "failed", failures: 1 });
      }
    });

    const minutesAgo = (n: number) => new Date(Date.now() - n * 60_000);
    /** Sent to Hatchet, and not heard of for so many minutes. */
    async function quiet(minutes: number, values: Record<string, unknown> = {}) {
      const id = await newLayer();
      await newSchedule(id, {
        next_run_at: null,
        last_status: "running",
        last_run_at: new Date(),
        run_id: randomUUID(),
        run_token: randomUUID(),
        hatchet_run_id: `lost-${id}`,
        run_seen_at: minutesAgo(minutes),
        ...values,
      });
      return id;
    }

    it("ends the runs that Hatchet has lost, and no others", async () => {
      const state = (id: string, s: "ended" | "unknown" | "cancelled") => {
        api.queue.states.set(`lost-${id}`, s);
        return id;
      };
      const [ended, unknown] = [state(await quiet(16), "ended"), state(await quiet(16), "unknown")];
      const cancelled = state(await quiet(16), "cancelled");
      const [active, recent] = [await quiet(60), state(await quiet(14), "ended")];
      const [job] = await sql(
        `insert into karta.jobs (type, status, layer_id, payload)
         values ('vector_ingest', 'running', $1, '{}') returning id`,
        [active],
      );
      const loading = state(await quiet(60, { job_id: job.id }), "ended");
      const made = runner();
      expect(await made.failLost()).toBe(3);
      for (const id of [ended, unknown]) {
        expect(await row(id)).toMatchObject({ last_status: "failed", failures: 1, run_id: null });
        expect((await row(id)).last_error).toMatch(/stopped in the middle/);
      }
      expect(await row(cancelled)).toMatchObject({ last_status: "cancelled", failures: 0 });
      for (const id of [active, recent, loading]) {
        expect((await row(id)).last_status).toBe("running");
      }

      // Hatchet can't be asked: nothing is known.
      const asked = await quiet(16);
      api.queue.states.set(`lost-${asked}`, new Error("no answer"));
      // Heard of while Hatchet was being asked.
      expect(await made.failLost()).toBe(0);
      state(asked, "ended");
      api.queue.whileAsked = async (runId) => {
        await sql(
          "update karta.layer_schedules set run_seen_at = now() where hatchet_run_id = $1",
          [runId],
        );
      };
      expect(await made.failLost()).toBe(0);
      expect((await row(asked)).last_status).toBe("running");
    });

    it("gives back a run that never started and that Hatchet has lost", async () => {
      const waiting = await quiet(16, { run_token: null });
      const claimed = await quiet(16, { run_token: null });
      const busy = await quiet(60, { run_token: null });
      api.queue.states.set(`lost-${waiting}`, "unknown");
      api.queue.states.set(`lost-${claimed}`, "unknown");
      // It starts after all while Hatchet is asked about it.
      api.queue.whileAsked = async (runId) => {
        if (runId !== `lost-${claimed}`) return;
        await sql(
          `update karta.layer_schedules set run_token = gen_random_uuid(), run_seen_at = now()
           where layer_id = $1`,
          [claimed],
        );
      };
      const made = runner();
      expect(await made.failLost()).toBe(0);
      expect(await row(waiting)).toMatchObject({ run_id: null, last_status: null, failures: 0 });
      expect((await row(waiting)).run_requested_at).not.toBeNull();
      for (const id of [claimed, busy]) {
        expect(await row(id)).toMatchObject({ hatchet_run_id: `lost-${id}`, failures: 0 });
      }
      // And runs.
      expect((await sent(waiting, made)).input.layer_id).toBe(waiting);
    });

    it("follows a job after everything has stopped", async () => {
      const id = await newLayer();
      await newSchedule(id);
      const first = run();
      const { job_id } = await withJob(id);
      await first.stop();
      expect((await row(id)).run_id).not.toBeNull();
      await work(job_id);
      await runner().round();
      expect(await row(id)).toMatchObject({ last_status: "ok", run_id: null, run_token: null });
    });

    /** A server that holds each answer until told: the first request is `finish[0]`. */
    function holdAnswers(): ((text?: string) => void)[] {
      const finish: ((text?: string) => void)[] = [];
      handler = (_, res) => {
        res.writeHead(200, { "content-length": 7 });
        res.write("con");
        finish.push((text = "tent") => res.end(text));
      };
      letGo = () => {
        for (const f of finish) f();
      };
      return finish;
    }
    const files = async (layerId: string) =>
      sql("select id, status, storage_key from karta.uploads where schedule_layer_id = $1", [
        layerId,
      ]);
    /** The run that a round has just sent for the layer. */
    async function sent(layerId: string, made: ScheduleRunner) {
      await made.round();
      const found = sentRuns().find((e) => e.input.layer_id === layerId);
      if (!found) throw new Error("no run was sent");
      return found;
    }

    it("lets only the last to claim a run write: the first wakes before there is a job", async () => {
      const id = await newLayer();
      await newSchedule(id);
      const finish = holdAnswers();
      const [frozen, other] = [runner(), runner()];
      const { input, runId } = await sent(id, frozen);
      const first = frozen.run(input, context({ runId }));
      await until("the first downloads", async () => finish.length === 1);
      const second = other.run(input, context({ runId, retries: 1 }));
      await until("the second downloads", async () => finish.length === 2);
      const { run_token } = await row(id);

      finish[0]?.();
      expect(await first).toEqual({ outcome: "gone" });
      expect(await row(id)).toMatchObject({ run_token, job_id: null, last_status: "running" });
      expect(await sql("select 1 from karta.jobs where layer_id = $1", [id])).toEqual([]);
      expect((await files(id)).map((f) => f.status)).toEqual(["aborted"]);
      expect(api.storage.objects.size).toBe(0);

      finish[1]?.();
      expect(await second).toEqual({ outcome: "loading" });
      expect(await sql("select 1 from karta.jobs where layer_id = $1", [id])).toHaveLength(1);
    });

    it("lets only the last to claim a run write: the first wakes after the job was made", async () => {
      const id = await newLayer();
      await newSchedule(id);
      const finish = holdAnswers();
      const [frozen, other] = [runner(), runner()];
      const { input, runId } = await sent(id, frozen);
      const first = frozen.run(input, context({ runId }));
      await until("the first downloads", async () => finish.length === 1);
      const second = other.run(input, context({ runId, retries: 1 }));
      await until("the second downloads", async () => finish.length === 2);
      finish[1]?.();
      expect(await second).toEqual({ outcome: "loading" });
      const before = await row(id);

      finish[0]?.();
      expect(await first).toEqual({ outcome: "gone" });
      expect(await row(id)).toEqual(before);
      const [job, ...more] = await sql("select * from karta.jobs where layer_id = $1", [id]);
      expect(more).toEqual([]);
      const mine = await files(id);
      expect(mine.find((f) => f.id === job.upload_id)?.status).toBe("uploaded");
      expect(mine.filter((f) => f.status === "aborted")).toHaveLength(1);
      expect([...api.storage.objects.keys()]).toEqual([
        mine.find((f) => f.id === job.upload_id)?.storage_key,
      ]);
      expect(api.queue.enqueued.filter((e) => e.task === "vector_ingest")).toHaveLength(1);

      const entries = await sql(
        "select 1 from karta.audit_events where entity_id = $1 and action = 'scheduled_refresh'",
        [id],
      );
      expect(entries).toHaveLength(1);

      // The same when the run has ended meanwhile.
      await work(job.id);
      await other.round();
      const done = await row(id);
      expect(done).toMatchObject({ last_status: "ok", run_id: null });
      expect(await frozen.run(input, context({ runId, retries: 2 }))).toEqual({ outcome: "gone" });
      expect(await row(id)).toEqual(done);
    });

    it("doesn't let an earlier attempt take the run from a later one", async () => {
      const id = await newLayer();
      await newSchedule(id);
      handler = (_, res) => res.destroy();
      const [frozen, other] = [runner(), runner()];
      const { input, runId } = await sent(id, frozen);
      await expect(other.run(input, context({ runId, retries: 1 }))).rejects.toBeInstanceOf(
        TaskTryAgain,
      );
      const before = await row(id);
      expect(before).toMatchObject({ run_attempt: 1, last_status: "running" });
      // The first, given up by Hatchet, wakes only now: its failure would be the end.
      expect(await frozen.run(input, context({ runId }))).toEqual({ outcome: "gone" });
      expect(await row(id)).toEqual(before);
      expect(requests).toHaveLength(1);

      handler = (_, res) => res.writeHead(200, { "content-length": 7 }).end("content");
      expect(await other.run(input, context({ runId, retries: 2 }))).toEqual({
        outcome: "loading",
      });
      const { job_id } = await row(id);
      await work(job_id);
      await other.round();
      // The next run counts from the start again.
      expect(await row(id)).toMatchObject({ run_attempt: null, run_token: null });
    });

    it("neither fails, nor ends, nor refreshes a run that another has claimed", async () => {
      for (const [answer, extra] of [
        [(res: http.ServerResponse) => res.writeHead(404).end(), {}],
        [(res: http.ServerResponse) => res.destroy(), {}],
        [(res: http.ServerResponse) => res.destroy(), { retries: MAX_RETRIES }],
        [(res: http.ServerResponse) => res.writeHead(304).end(), {}],
      ] as const) {
        const id = await newLayer();
        await newSchedule(id);
        const waiting: http.ServerResponse[] = [];
        handler = (_, res) => void waiting.push(res);
        const made = runner();
        const { input, runId } = await sent(id, made);
        const first = made.run(input, context({ runId, ...extra }));
        await until("it asks", async () => waiting.length === 1);
        await sql("update karta.layer_schedules set run_token = $1 where layer_id = $2", [
          randomUUID(),
          id,
        ]);
        const before = await row(id);
        const [res] = waiting;
        if (res) answer(res);
        expect(await first).toEqual({ outcome: "gone" });
        expect(await row(id)).toEqual(before);
      }
    });

    it("sends the job of an execution that died right after recording it", async () => {
      const id = await newLayer();
      await newSchedule(id);
      let died = () => {};
      const dead = new Promise<void>((resolve) => {
        died = resolve;
      });
      const dying = runner({
        jobs: {
          record: api.jobs.record,
          enqueue: () => {
            died();
            return new Promise((_, reject) => {
              letGo = () => reject(new Error("the end of the test"));
            });
          },
        },
      });
      const { input, runId } = await sent(id, dying);
      const first = dying.run(input, context({ runId }));
      first.catch(() => {});
      await dead;
      const { job_id } = await row(id);
      const again = () => runner().run(input, context({ runId, retries: 1 }));
      expect(await again()).toEqual({ outcome: "gone" });
      expect(await again()).toEqual({ outcome: "gone" });
      const loads = api.queue.enqueued.filter((e) => e.task === "vector_ingest");
      expect(loads.map((e) => e.input.job_id)).toEqual([job_id]);
      const entries = await sql(
        "select details from karta.audit_events where entity_id = $1 and action = 'scheduled_refresh'",
        [id],
      );
      expect(entries.map((e) => e.details.jobId)).toEqual([job_id]);
      expect(requests).toHaveLength(1);
    });

    it("gives a run up as soon as it is no longer its own", async () => {
      const id = await newLayer();
      const finish = holdAnswers();
      await newSchedule(id);
      const made = runner({ beatMs: 20 });
      const { input, runId } = await sent(id, made);
      await sql("update karta.layer_schedules set run_seen_at = now() - interval '10 min'");
      const done = made.run(input, context({ runId }));
      await until("it downloads", async () => finish.length === 1);
      const { run_seen_at } = await row(id);
      await until("it is heard of", async () => (await row(id)).run_seen_at > run_seen_at);
      expect((await put(manager, id, {})).json.error).toBe("schedule_running");
      expect((await ask(manager, "DELETE", `/layers/${id}/schedule`)).status).toBe(204);
      // Without the rest of the file.
      expect(await done).toEqual({ outcome: "gone" });
      expect(await sql("select 1 from karta.jobs where layer_id = $1", [id])).toEqual([]);
      expect(api.storage.objects.size).toBe(0);
    });

    it("does not take a run for gone while it still waits for its row", async () => {
      const id = await newLayer();
      await newSchedule(id);
      const made = runner({ beatMs: 5 });
      const { input, runId } = await sent(id, made);
      let done: Promise<unknown> | undefined;
      await db.transaction(async (tx) => {
        await tx.execute(`select 1 from karta.layer_schedules where layer_id = '${id}' for update`);
        done = made.run(input, context({ runId }));
        await new Promise((resolve) => setTimeout(resolve, 200));
      });
      expect(await done).toEqual({ outcome: "loading" });
    });

    it("tries a broken connection again, and counts one failure at the last try", async () => {
      const id = await newLayer();
      await newSchedule(id);
      handler = (_, res) => res.destroy();
      const made = runner();
      const { input, runId } = await sent(id, made);
      for (let retries = 0; retries < MAX_RETRIES; retries++) {
        const tried = made.run(input, context({ runId, retries }));
        await expect(tried).rejects.toBeInstanceOf(TaskTryAgain);
        expect(await row(id)).toMatchObject({ last_status: "running", failures: 0 });
      }
      const last = made.run(input, context({ runId, retries: MAX_RETRIES }));
      await expect(last).rejects.toBeInstanceOf(TaskFailed);
      await expect(last).rejects.toThrow(/can't find the address/);
      expect(await row(id)).toMatchObject({ last_status: "failed", failures: 1, run_id: null });
      expect(requests).toHaveLength(MAX_RETRIES + 1);
    });

    it("tries again what may pass, and nothing else", async () => {
      const download = (error: Error) => ({
        downloader: { download: () => Promise.reject(error) },
      });
      const cases: [Error, boolean, boolean][] = [
        // The error, and whether it is tried again: by schedule, and by hand.
        [new OutboundError("network", "x"), true, false],
        [new OutboundError("timeout", "x"), true, false],
        // Else the time would tell which internal names exist.
        [new OutboundError("blocked_address", "x"), true, false],
        [new OutboundError("bad_status", "x"), false, false],
        [new OutboundError("too_slow", "x"), false, false],
        [new Error("storage is down"), true, true],
      ];
      for (const [error, scheduled, byHand] of cases) {
        for (const [asked, again] of [
          [false, scheduled],
          [true, byHand],
        ]) {
          const id = await newLayer();
          await newSchedule(id, asked ? { next_run_at: null } : {});
          if (asked) {
            expect((await ask(manager, "POST", `/layers/${id}/schedule/run`)).status).toBe(202);
          }
          const made = runner(download(error));
          const { input } = await sent(id, made);
          await expect(made.run(input, context())).rejects.toBeInstanceOf(
            again ? TaskTryAgain : TaskFailed,
          );
          expect((await row(id)).last_status).toBe(again ? "running" : "failed");
        }
      }
    });

    it("ends as cancelled when it is cancelled in Hatchet", async () => {
      const id = await newLayer();
      await newSchedule(id, { failures: 2 });
      const finish = holdAnswers();
      const made = runner();
      const { input, runId } = await sent(id, made);
      const cancel = new AbortController();
      const done = made.run(input, context({ runId, signal: cancel.signal }));
      await until("it downloads", async () => finish.length === 1);
      cancel.abort();
      expect(await done).toEqual({ outcome: "cancelled" });
      expect(await row(id)).toMatchObject({
        last_status: "cancelled",
        failures: 2,
        run_id: null,
        run_requested_at: null,
      });
      expect(api.storage.objects.size).toBe(0);
    });

    it("gives the row back when Hatchet doesn't take the run, or a round dies before it asks", async () => {
      const id = await newLayer();
      await newSchedule(id, { next_run_at: null });
      await ask(manager, "POST", `/layers/${id}/schedule/run`);
      api.queue.failWith = new Error("no Hatchet");
      const made = runner();
      await expect(made.round()).rejects.toThrow("no Hatchet");
      const wanted = { run_id: null, hatchet_run_id: null, last_status: null, run_by_hand: true };
      expect(await row(id)).toMatchObject(wanted);
      expect((await row(id)).run_requested_at).not.toBeNull();

      // Claimed, and the process died: not for the first two minutes, a round may be at it.
      const dead = async (minutes: number) => {
        await sql(
          `update karta.layer_schedules set run_id = gen_random_uuid(), run_requested_at = null,
             run_token = null, hatchet_run_id = null, last_status = 'running', run_seen_at = $2
           where layer_id = $1`,
          [id, minutesAgo(minutes)],
        );
        return (await row(id)).run_id;
      };
      api.queue.failWith = undefined;
      const young = await dead(1);
      await made.round();
      expect((await row(id)).run_id).toBe(young);
      const old = await dead(3);
      await made.round();
      const now = await row(id);
      expect(now.run_id).not.toBe(old);
      expect(now).toMatchObject({ failures: 0, hatchet_run_id: sentRuns()[0]?.runId });
      // Hatchet had that one after all: it finds its run gone.
      expect(await made.run({ layer_id: id, run_id: old }, context())).toEqual({ outcome: "gone" });
      expect(requests).toHaveLength(0);
      expect(await row(id)).toEqual(now);
    });

    it("keeps a run that has started although the answer of Hatchet got lost", async () => {
      const id = await newLayer();
      await newSchedule(id);
      const finish = holdAnswers();
      let done: Promise<unknown> = Promise.resolve();
      const made: ScheduleRunner = runner({
        queue: {
          ...api.queue,
          enqueue: async (_, input) => {
            done = made.run(input, context());
            await until("it downloads", async () => finish.length === 1);
            throw new Error("no answer");
          },
        },
      });
      await expect(made.round()).rejects.toThrow("no answer");
      expect((await row(id)).run_token).not.toBeNull();
      finish[0]?.();
      expect(await done).toEqual({ outcome: "loading" });
    });

    it("waits for a replace that began while the run waited for its turn", async () => {
      const id = await newLayer();
      await newSchedule(id);
      const made = runner();
      const { input, runId } = await sent(id, made);
      await sql(
        `insert into karta.jobs (type, status, layer_id, payload)
         values ('vector_ingest', 'running', $1, '{}')`,
        [id],
      );
      expect(await made.run(input, context({ runId }))).toEqual({ outcome: "given_back" });
      expect(requests).toHaveLength(0);
      expect(await row(id)).toMatchObject({ run_id: null, failures: 0 });
      expect((await row(id)).run_requested_at).not.toBeNull();
    });

    it("gives the downloads under way back at once when it is stopped", async () => {
      const id = await newLayer();
      await newSchedule(id);
      const finish = holdAnswers();
      // Storage that takes its time to let go of the file.
      const discard = vi.fn(() => new Promise<void>(() => {}));
      const made = runner({ stopGraceMs: 50, uploads: { ...api.uploads, discard } });
      const { input, runId } = await sent(id, made);
      const done = made.run(input, context({ runId }));
      await until("it downloads", async () => finish.length === 1);
      await made.stop();
      // Given back although the storage never answers. `stop` waits only 50 ms here,
      // which a busy machine can need for the write itself.
      await until("it is given back", async () => (await row(id)).run_id === null);
      expect(await row(id)).toMatchObject({
        run_id: null,
        run_token: null,
        run_by_hand: false,
        failures: 0,
      });
      expect((await row(id)).run_requested_at).not.toBeNull();
      expect(await done).toEqual({ outcome: "given_back" });

      // One that Hatchet still gives it is another replica's; it starts no round.
      const other = runner();
      const next = await sent(id, other).then(() => sentRuns().at(-1));
      expect(next?.input.run_id).not.toBe(input.run_id);
      expect(await made.run(next?.input ?? {}, context())).toEqual({ outcome: "given_back" });
      expect((await row(id)).run_id).toBeNull();
      await made.round();
      expect((await row(id)).run_id).toBeNull();
      expect(finish).toHaveLength(1);
    });

    it("stops in time with a database that doesn't answer", async () => {
      const id = await newLayer();
      await newSchedule(id);
      const finish = holdAnswers();
      let silent = false;
      const update: Db["update"] = (table) => {
        if (!silent) return db.update(table);
        const never = new Promise(() => {});
        const query = { set: () => query, where: () => never };
        return query as never;
      };
      const made = runner({
        db: new Proxy(db, { get: (d, key) => (key === "update" ? update : Reflect.get(d, key)) }),
        stopGraceMs: 50,
      });
      const { input, runId } = await sent(id, made);
      void made.run(input, context({ runId }));
      await until("it downloads", async () => finish.length === 1);
      silent = true;
      const late = new Promise((resolve) => setTimeout(resolve, 2_000, "late"));
      const stopped = await Promise.race([made.stop(), late]);
      silent = false;
      expect(stopped).not.toBe("late");
    });

    it("begins again after a restart in the middle of a download", async () => {
      const id = await newLayer();
      handler = (_, res) => void res.writeHead(200, { "content-length": 7 }).write("con");
      await newSchedule(id);
      const first = run();
      await until("it downloads", async () => requests.length === 1);
      await first.stop();
      expect(await row(id)).toMatchObject({ run_id: null, failures: 0 });
      expect((await ask(manager, "GET", `/layers/${id}/schedule`)).json.schedule.lastStatus).toBe(
        "running",
      );
      handler = (_, res) => res.writeHead(200, { "content-length": 7 }).end("content");
      run();
      await withJob(id);
    });
  });

  describe("the API", () => {
    const url = "https://data.example/parcels.gpkg?token=hidden";

    it("saves a schedule and never gives the header's value back", async () => {
      const id = await newLayer();
      expect((await ask(manager, "GET", `/layers/${id}/schedule`)).json).toEqual({
        schedule: null,
      });
      const header = { name: "Authorization", value: SECRET };
      const saved = await put(manager, id, { url, header, atHour: 2, atMinute: 30 });
      expect(saved.status).toBe(200);
      expect(saved.json.schedule).toMatchObject({
        url,
        headerName: "Authorization",
        hasHeader: true,
        every: "day",
        atHour: 2,
        atMinute: 30,
        enabled: true,
        stopped: false,
        lastStatus: null,
        setBy: { id: manager.id, name: "Mia" },
      });
      expect(saved.json.schedule.nextRunAt).toMatch(/T02:30:00\.000Z$/);
      expect(saved.text).not.toContain("s3cr3t");
      const stored = await row(id);
      expect(secrets.decrypt(stored.secret_ciphertext)).toBe(SECRET);

      await ask(manager, "DELETE", `/layers/${id}/schedule`);
      const entries = await until("both are recorded", async () => {
        const found = await sql(
          "select * from karta.audit_events where entity_id = $1 order by at",
          [id],
        );
        return found.length === 2 && found;
      });
      expect(entries.map((e) => [e.entity_type, e.action])).toEqual([
        ["layer", "set_schedule"],
        ["layer", "remove_schedule"],
      ]);
      expect(JSON.stringify(entries)).not.toMatch(/data\.example|hidden|s3cr3t|Authorization/);
    });

    it("keeps the header while the address stays the same, to the letter", async () => {
      const id = await newLayer();
      const header = { name: "X-Key", value: SECRET };
      const has = async (body: Record<string, unknown>) =>
        (await put(manager, id, body)).json.schedule.hasHeader;
      expect(await has({ url, header })).toBe(true);
      expect(await has({})).toBe(true);
      expect(await has({ url, header: { name: "X-Key" } })).toBe(true);
      // Another path of the same server may be someone else's.
      expect(await has({ url: "https://data.example/other.gpkg" })).toBe(false);
      expect(await has({ url, header })).toBe(true);
      expect(await has({ url: `${url}&more`, header: { name: "X-Key" } })).toBe(false);
      expect(await has({ url, header })).toBe(true);
      // Another port, scheme or host is another server, whatever name is sent along.
      expect(
        await has({ url: "https://data.example:8443/a.gpkg", header: { name: "X-Key" } }),
      ).toBe(false);
      expect((await row(id)).secret_ciphertext).toBeNull();
      expect((await put(manager, id, { header: { name: "X-Key" } })).json.error).toBe(
        "invalid_header",
      );
      expect(await has({ url, header })).toBe(true);
      expect(await has({ header: null })).toBe(false);
      for (const name of ["Host", "Cookie", "bad name"]) {
        const { status, json } = await put(manager, id, { header: { name, value: "x" } });
        expect([status, json.error], name).toEqual([400, "invalid_header"]);
      }
    });

    it("lets only an admin set an allowed private address, and others change the rest", async () => {
      const id = await newLayer();
      const inside = "http://10.1.2.3/a.gpkg";
      for (const [who, address] of [
        [manager, inside],
        [manager, "http://127.0.0.1/a.gpkg"],
        [admin, "http://127.0.0.1/a.gpkg"],
        [admin, "http://169.254.169.254/a.gpkg"],
        [manager, "ftp://data.example/a.gpkg"],
        [manager, "https://me:pw@data.example/a.gpkg"],
        [manager, "nonsense"],
      ] as const) {
        const { status, json, text } = await put(who, id, { url: address });
        expect([status, json.error], address).toEqual([422, "url_not_allowed"]);
        expect(text).not.toContain("a.gpkg");
      }
      expect((await put(admin, id, { url: inside })).status).toBe(200);
      const byAdmin = async () => (await row(id)).address_by_admin;
      expect(await byAdmin()).toBe(true);
      // The times, the header and turning it off say nothing of the address.
      expect((await put(manager, id, { url: inside, enabled: false })).status).toBe(200);
      expect(await byAdmin()).toBe(true);
      // What is sent there is the admin's to say: no header added, changed or removed.
      const setHeader = { header: { name: "X-Key", value: "v" } };
      const refused = async (body: Record<string, unknown>) => {
        const { status, json, text } = await put(manager, id, body);
        expect([status, json.error]).toEqual([403, "admin_required"]);
        expect(text).not.toContain("10.1.2.3");
      };
      await refused(setHeader);
      expect((await put(admin, id, setHeader)).status).toBe(200);
      await refused({ url: inside, header: { name: "X-Key", value: "mine" } });
      await refused({ header: { name: "X-Other" } });
      await refused({ header: null });
      expect((await put(manager, id, { header: { name: "X-Key" }, atHour: 4 })).status).toBe(200);
      const kept = await row(id);
      expect(secrets.decrypt(kept.secret_ciphertext)).toBe("v");
      expect(kept).toMatchObject({ address_by_admin: true, at_hour: 4 });
      expect((await put(manager, id, { url: `${inside}?other` })).json.error).toBe(
        "url_not_allowed",
      );
      expect((await put(manager, id, { url })).status).toBe(200);
      expect(await byAdmin()).toBe(false);
      expect((await row(id)).secret_ciphertext).toBeNull();
      // A public address needs no approval and gets none, whoever sets it: its
      // name could lead inside tomorrow. Its header is for all who manage the layer.
      expect((await put(admin, id, { url: `${url}&admin` })).status).toBe(200);
      expect(await byAdmin()).toBe(false);
      expect((await put(manager, id, setHeader)).status).toBe(200);
      await put(manager, id, { url });
      // Nor does a lookup that fails between the two checks approve one.
      let asked = 0;
      const shaky = createScheduleService(db, {
        downloader: {
          check: async () => {
            asked += 1;
            if (asked > 1) throw new OutboundError("network", "no answer");
          },
        } as never,
        secrets,
      });
      const input = { url: "https://other.example/a", every: "day", enabled: true } as never;
      await expect(shaky.set(id, input, admin)).rejects.toMatchObject({ code: "url_not_allowed" });
      expect((await row(id)).url).toBe(url);
      // Nor does an admin approve someone else's address by moving the time.
      await put(admin, id, { url, atHour: 5 });
      await put(admin, id, { header: { name: "X-Key", value: "v" } });
      expect(await byAdmin()).toBe(false);
    });

    it("looks up two addresses at once for one person, and still others' (D-223)", async () => {
      const ids = [await newLayer(), await newLayer(), await newLayer()];
      let asked = 0;
      let answer = () => {};
      const answered = new Promise<void>((resolve) => {
        answer = resolve;
      });
      const slow = createScheduleService(db, {
        downloader: {
          check: () => {
            asked += 1;
            return answered;
          },
        } as never,
        secrets,
      });
      const input = { url: "https://slow.example/a", every: null, enabled: true } as never;
      const set = (id = "", user: CurrentUser) => slow.set(id, input, user);
      const first = [set(ids[0], manager), set(ids[1], manager)];
      await vi.waitFor(() => expect(asked).toBe(2));
      await expect(set(ids[2], manager)).rejects.toMatchObject({
        status: 429,
        code: "too_many_checks",
      });
      const others = set(ids[2], admin);
      await vi.waitFor(() => expect(asked).toBe(3));
      answer();
      await Promise.all([...first, others]);
      await expect(set(ids[2], manager)).resolves.toMatchObject({ enabled: true });
    });

    it("clears a failure that was dealt with, and only then", async () => {
      const id = await newLayer();
      const failed = { last_status: "failed", last_error: "Broken.", last_ended_at: new Date() };
      const again = async (values: Record<string, unknown>, body: Record<string, unknown>) => {
        await sql("delete from karta.layer_schedules where layer_id = $1", [id]);
        await newSchedule(id, { ...failed, address_by_admin: false, url, ...values });
        const { schedule } = (await put(manager, id, body)).json;
        const { json } = await ask<{ failures: ScheduleFailure[] }>(
          manager,
          "GET",
          "/schedules/failures",
        );
        return [schedule.lastStatus, schedule.lastError, json.failures.length];
      };
      expect(await again({}, { url: `${url}&new` })).toEqual([null, null, 0]);
      expect(await again({}, { header: { name: "X-Key", value: "v" } })).toEqual([null, null, 0]);
      expect(await again({ enabled: false, failures: 10 }, {})).toEqual([null, null, 0]);
      expect(await again({}, { atHour: 5 })).toEqual(["failed", "Broken.", 1]);
      // What went well is still true.
      expect(await again({ last_status: "ok", last_error: null }, { url: `${url}&new` })).toEqual([
        "ok",
        null,
        0,
      ]);
    });

    it("asks for an address for an upload, and has none for a table or a remote layer", async () => {
      const id = await newLayer();
      expect((await put(manager, id, {})).json.error).toBe("url_required");
      const [table, remote] = await sql(
        `insert into karta.layers (slug, kind, source_type, title)
         values ($1, 'vector', 'postgis_table', 'T'), ($2, 'raster', 'remote', 'R') returning id`,
        [randomUUID(), randomUUID()],
      );
      expect((await put(admin, table.id, { url })).json.error).toBe("url_not_allowed");
      expect((await put(admin, table.id, { every: "week" })).status).toBe(200);
      expect((await put(admin, remote.id, { url })).json.error).toBe("schedule_not_supported");
    });

    it("runs on request, once at a time", async () => {
      const id = await newLayer();
      expect((await ask(manager, "POST", `/layers/${id}/schedule/run`)).json.error).toBe(
        "schedule_not_found",
      );
      await put(manager, id, { url, every: null, enabled: false });
      const first = await ask(manager, "POST", `/layers/${id}/schedule/run`);
      expect([first.status, first.json.schedule.lastStatus]).toEqual([202, "running"]);
      expect((await ask(manager, "POST", `/layers/${id}/schedule/run`)).json.error).toBe(
        "schedule_running",
      );
      const busy = await newLayer();
      await put(manager, busy, { url });
      await sql(
        `insert into karta.jobs (type, status, layer_id, payload)
         values ('vector_ingest', 'queued', $1, '{}')`,
        [busy],
      );
      expect((await ask(manager, "POST", `/layers/${busy}/schedule/run`)).json.error).toBe(
        "replace_active",
      );
    });

    it("lets a schedule be changed or removed while its run only waits", async () => {
      const dropped = {
        run_id: null,
        run_token: null,
        run_attempt: null,
        hatchet_run_id: null,
        run_seen_at: null,
        run_requested_at: null,
        run_by_hand: false,
      };
      const status = async (id: string) =>
        (await ask(manager, "GET", `/layers/${id}/schedule`)).json.schedule?.lastStatus;
      const reloadNow = async () => {
        const id = await newLayer();
        await put(manager, id, { url });
        expect((await ask(manager, "POST", `/layers/${id}/schedule/run`)).status).toBe(202);
        expect(await status(id)).toBe("running");
        return id;
      };

      // Nothing runs in the background, so no round comes.
      const waiting = await reloadNow();
      const off = await put(manager, waiting, { enabled: false });
      expect([off.status, off.json.schedule.lastStatus]).toEqual([200, null]);
      expect(await row(waiting)).toMatchObject(dropped);

      // In Hatchet, behind others.
      const queued = await reloadNow();
      const made = runner();
      await made.round();
      const { input } = sentRuns().find((e) => e.input.layer_id === queued) ?? { input: {} };
      expect((await row(queued)).run_id).not.toBeNull();
      expect((await put(manager, queued, { every: "week" })).status).toBe(200);
      expect(await row(queued)).toMatchObject({ ...dropped, last_status: null, enabled: true });
      expect(await status(queued)).toBeNull();
      expect(await made.run(input, context())).toEqual({ outcome: "gone" });
      expect(requests).toHaveLength(0);

      const removed = await reloadNow();
      expect((await ask(manager, "DELETE", `/layers/${removed}/schedule`)).status).toBe(204);

      // One whose job is under way has begun.
      const loading = await reloadNow();
      await sql(
        `with j as (insert into karta.jobs (type, status, layer_id, payload)
           values ('vector_ingest', 'running', $1, '{}') returning id)
         update karta.layer_schedules set run_id = gen_random_uuid(), run_requested_at = null,
           job_id = (select id from j) where layer_id = $1`,
        [loading],
      );
      expect((await put(manager, loading, {})).json.error).toBe("schedule_running");
    });

    it("lists what fails to those who manage it, until it is turned off", async () => {
      const failed = {
        last_status: "failed",
        last_error: "Broken.",
        last_run_at: new Date(),
        last_ended_at: new Date(),
      };
      const [mine, other, stopped] = [await newLayer(), await newLayer(), await newLayer()];
      await newSchedule(mine, { ...failed, failures: 2 });
      await newSchedule(stopped, { ...failed, failures: 10, enabled: false });
      await newSchedule(other, failed);
      await sql("delete from karta.permissions where layer_id = $1", [other]);
      const list = async (user: CurrentUser) =>
        (await ask<{ failures: ScheduleFailure[] }>(user, "GET", "/schedules/failures")).json
          .failures;
      expect((await list(manager)).map((f) => f.layer.id).sort()).toEqual([mine, stopped].sort());
      expect((await list(manager)).find((f) => f.layer.id === stopped)).toMatchObject({
        stopped: true,
        error: "Broken.",
      });
      expect(await list(admin)).toHaveLength(3);
      await put(manager, mine, { enabled: false });
      expect((await list(manager)).map((f) => f.layer.id)).toEqual([stopped]);
    });

    it("leaves a schedule's work out of the jobs that are news", async () => {
      const id = await newLayer();
      const add = (status: string, by: string | null) =>
        sql(
          `insert into karta.jobs (type, status, layer_id, payload, created_by)
           values ('vector_ingest', $1::karta.job_status, $2, '{}', $3)`,
          [status, id, by],
        );
      await add("succeeded", null);
      await add("failed", null);
      await add("succeeded", manager.id);
      const list = async (query: string) =>
        (
          await ask<{ jobs: { layerId: string; status: string; createdBy: string | null }[] }>(
            manager,
            "GET",
            `/jobs?limit=200${query}`,
          )
        ).json.jobs.filter((j) => j.layerId === id);
      expect(await list("")).toHaveLength(3);
      const news = await list("&routine=false");
      expect(news).toHaveLength(2);
      expect(news.some((j) => j.status === "succeeded" && j.createdBy === null)).toBe(false);
    });

    it.each(["attachment_process", "drop_uploaded_table"])(
      "leaves %s out of the news, unless it failed (D-186, D-198)",
      async (type) => {
        const id = await newLayer();
        for (const status of ["succeeded", "succeeded", "failed"]) {
          await sql(
            `insert into karta.jobs (type, status, layer_id, payload, created_by)
           values ($4, $1::karta.job_status, $2, '{}', $3)`,
            [status, id, manager.id, type],
          );
        }
        const statuses = async (query: string) =>
          (
            await ask<{ jobs: { layerId: string; status: string }[] }>(
              manager,
              "GET",
              `/jobs?limit=200&maintenance=true${query}`,
            )
          ).json.jobs
            .filter((j) => j.layerId === id)
            .map((j) => j.status)
            .sort();
        // The Jobs page still lists them.
        expect(await statuses("")).toEqual(["failed", "succeeded", "succeeded"]);
        expect(await statuses("&routine=false")).toEqual(["failed"]);
      },
    );
  });
});
