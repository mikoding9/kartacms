/** Whose share of the worker a load takes, and how many a person may have (D-223). */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { CurrentUser } from "../auth/guard.js";
import { createDb, type Db } from "../db/client.js";
import { setupDatabase } from "../db/setup.js";
import { ApiError } from "../errors.js";
import { type FakeQueue, type FakeStorage, fakeQueue, fakeStorage } from "../testing/fakes.js";
import { addPerson } from "../testing/people.js";
import { adminUrl, createTestDatabase, type TestDatabase } from "../testing/pg.js";
import { createUploadService, type UploadService } from "../uploads/service.js";
import { createJobService, type JobService } from "./service.js";

const outcome = (promise: Promise<unknown>): Promise<string> =>
  promise.then(
    () => "done",
    (e: unknown) => {
      if (e instanceof ApiError) return `${e.status} ${e.code}`;
      throw e;
    },
  );

describe.skipIf(!adminUrl)("loads of one person (integration, D-223)", () => {
  let testDb: TestDatabase;
  let db: Db;
  let queue: FakeQueue;
  let storage: FakeStorage;
  let jobs: JobService;
  let uploads: UploadService;
  let ada: CurrentUser;
  let bo: CurrentUser;
  let people = 0;

  beforeAll(async () => {
    testDb = await createTestDatabase();
    await setupDatabase({
      migrationDatabaseUrl: testDb.urlFor("karta_owner"),
      dataSchema: "karta_data",
    });
    db = createDb(testDb.urlFor("karta_app"), "5s");
  });

  afterAll(async () => {
    await db?.$client.end();
    await testDb?.drop();
  });

  beforeEach(async () => {
    queue = fakeQueue();
    storage = fakeStorage();
    jobs = createJobService(db, queue, { maxUnfinishedLoads: 2 });
    uploads = createUploadService(db, storage, jobs, { maxBytes: 1024 ** 2 });
    ada = await addPerson(testDb, `Ada ${++people}`, "admin");
    bo = await addPerson(testDb, `Bo ${people}`, "admin");
  });

  /** An upload whose file has arrived. */
  async function sent(user: CurrentUser, filename = "a.gpkg"): Promise<string> {
    const file = { filename, size: 10, contentType: "" };
    const { upload } = await uploads.create(file, user);
    storage.objects.set(`uploads/${upload.id}/${filename}`, 10);
    return upload.id;
  }
  const complete = (id: string, user: CurrentUser) => uploads.complete(id, undefined, user);
  const end = (id: string, status: string) =>
    testDb.query("superuser", "update karta.jobs set status = $2 where id = $1", [id, status]);

  it("tells the queue whose load it is, and nothing for other jobs", async () => {
    await complete(await sent(ada), ada);
    await complete(await sent(bo, "b.tif"), bo);
    await jobs.start({ type: "noop", payload: {}, createdBy: ada.id });
    expect(queue.enqueued.map(({ task, metadata }) => [task, metadata])).toEqual([
      ["vector_ingest", { person: ada.id }],
      ["raster_build", { person: bo.id }],
      ["noop", undefined],
    ]);
  });

  it("counts a load that nobody started for the person whose file it is", async () => {
    const id = await sent(ada);
    const load = { type: "vector_ingest", payload: { upload_id: id }, uploadId: id } as const;
    await jobs.start(load);
    await testDb.query("superuser", "update karta.uploads set counts_for = null where id = $1", [
      id,
    ]);
    await jobs.start(load);
    expect(queue.enqueued.map((e) => e.metadata)).toEqual([{ person: ada.id }, undefined]);
  });

  it("refuses one too many, also of several at once, and keeps the file for later", async () => {
    const files = [await sent(ada), await sent(ada, "b.tif"), await sent(ada), await sent(ada)];
    const outcomes = await Promise.all(files.map((id) => outcome(complete(id, ada))));
    expect(outcomes.sort()).toEqual(["409 too_many_loads", "409 too_many_loads", "done", "done"]);
    // Before the next file is sent.
    expect(await outcome(sent(ada))).toBe("409 too_many_loads");
    // Others have their own.
    expect(await outcome(sent(bo).then((id) => complete(id, bo)))).toBe("done");

    const { uploads: left } = await uploads.list({ status: ["pending"] }, ada);
    const waiting = left.filter((u) => files.includes(u.id));
    expect(waiting).toHaveLength(2);
    const job = queue.enqueued[0]?.input.job_id as string;
    await end(job, "succeeded");
    expect(await outcome(complete(waiting[0]?.id as string, ada))).toBe("done");
  });

  it("counts a retry too", async () => {
    const first = (await complete(await sent(ada), ada)).job.id;
    await end(first, "failed");
    const second = await sent(ada);
    const third = await sent(ada);
    await complete(second, ada);
    const last = (await complete(third, ada)).job.id;
    expect(await outcome(jobs.retry(first, ada))).toBe("409 too_many_loads");
    expect((await jobs.get(first, ada)).status).toBe("failed");
    await end(last, "cancelled");
    expect(await outcome(jobs.retry(first, ada))).toBe("done");
    expect(queue.enqueued.at(-1)).toMatchObject({ metadata: { person: ada.id } });
  });
});
