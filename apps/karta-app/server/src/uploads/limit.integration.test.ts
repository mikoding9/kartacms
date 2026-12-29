/**
 * The storage limit per person (D-196) through /api, over PostgreSQL. The worker
 * is played by SQL. Files that schedules fetch: schedules.integration.test.ts.
 */
import { readFileSync } from "node:fs";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { CurrentUser } from "../auth/guard.js";
import { createDb, type Db } from "../db/client.js";
import { setupDatabase } from "../db/setup.js";
import {
  addUploadLayer,
  givePermission,
  TEST_APP_URL,
  type TestApiOptions,
  testApi,
} from "../testing/api.js";
import { importFile } from "../testing/imports.js";
import { expectDocumented } from "../testing/openapi.js";
import { addPerson, addTeam, type TestTeam } from "../testing/people.js";
import { adminUrl, createTestDatabase, type TestDatabase } from "../testing/pg.js";
import { sizeText } from "./limit.js";
import { MULTIPART_THRESHOLD } from "./service.js";

// biome-ignore lint/suspicious/noExplicitAny: response bodies are checked field by field.
type Json = any;
type Answer = { status: number; body: Json };

it("writes sizes as the panel does", () => {
  expect([0, 1023, 1024, 1536, 200 * 1024 ** 2, 2 * 1024 ** 4].map(sizeText)).toEqual([
    "0 bytes",
    "1023 bytes",
    "1 KB",
    "1.5 KB",
    "200 MB",
    "2 TB",
  ]);
});

describe.skipIf(!adminUrl)("the storage limit (integration, D-196)", () => {
  let testDb: TestDatabase;
  let db: Db;
  let api: ReturnType<typeof testApi>;
  let team: TestTeam;
  const options: TestApiOptions = {};
  let people = 0;
  /** An admin; and, new for each test, two publishers of the same team. */
  let ada: CurrentUser;
  let pia: CurrentUser;
  let quin: CurrentUser;

  const sql = async (text: string, params?: unknown[]): Promise<Json[]> =>
    (await testDb.query("superuser", text, params)).rows;

  async function send(
    as: CurrentUser,
    path: string,
    init: { method?: string; body?: unknown } = {},
  ): Promise<Answer> {
    const res = await api.app.request(`/api${path}`, {
      method: init.method ?? "GET",
      headers: {
        origin: TEST_APP_URL,
        "x-test-user": as.id,
        "content-type": "application/json",
      },
      ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
    });
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : undefined };
  }
  const post = (as: CurrentUser, path: string, body: unknown = {}) =>
    send(as, path, { method: "POST", body });
  const code = ({ status, body }: Answer) => (status < 400 ? "ok" : `${status} ${body?.error}`);
  const refused = "409 storage_limit";

  const storage = async (as: CurrentUser): Promise<Json> => {
    const res = await send(as, "/me/storage");
    expectDocumented("getMyStorage", 200, res.body);
    return res.body;
  };
  const used = async (as: CurrentUser): Promise<number> => (await storage(as)).used;

  const begin = (as: CurrentUser, size: number) =>
    post(as, "/uploads", {
      filename: "x.geojson",
      size,
      contentType: "application/geo+json",
      teamId: team.id,
    });
  const keyOf = async (id: string): Promise<string> =>
    (await sql("select storage_key from karta.uploads where id = $1", [id]))[0].storage_key;
  /** An upload whose file has arrived, not yet completed. */
  async function begun(as: CurrentUser, size: number): Promise<string> {
    const made = await begin(as, size);
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    const { id } = made.body.upload;
    api.storage.objects.set(await keyOf(id), size);
    return id;
  }
  const complete = (as: CurrentUser, id: string, body: unknown = {}) =>
    post(as, `/uploads/${id}/complete`, body);
  const statusOf = async (id: string): Promise<string> =>
    (await sql("select status from karta.uploads where id = $1", [id]))[0].status;

  async function photoLayer(): Promise<{ id: string; data: string }> {
    const { id } = await addUploadLayer(testDb);
    await sql("update karta.layers set attachments_enabled = true where id = $1", [id]);
    await givePermission(testDb, team.id, id, ["read", "write", "manage"]);
    return { id, data: (await send(ada, `/layers/${id}/items/1`)).body.data };
  }
  const beginPhoto = (as: CurrentUser, layer: { id: string; data: string }, size: number) =>
    post(as, `/layers/${layer.id}/items/1/attachments`, {
      data: layer.data,
      filename: "a.pdf",
      size,
      contentType: "application/pdf",
    });
  /** A photo or PDF that has arrived, not yet completed. */
  async function sentPhoto(
    as: CurrentUser,
    layer: { id: string; data: string },
    size: number,
  ): Promise<string> {
    const made = await beginPhoto(as, layer, size);
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    const { id } = made.body.attachment;
    api.storage.objects.set(`attachments/${layer.id}/${id}/original`, size);
    return id;
  }

  beforeAll(async () => {
    testDb = await createTestDatabase();
    await setupDatabase({
      migrationDatabaseUrl: testDb.urlFor("karta_owner"),
      dataSchema: "karta_data",
    });
    team = await addTeam(testDb, "Planners");
    ada = await addPerson(testDb, "Ada", "admin");
    db = createDb(testDb.urlFor("karta_app"), "10s");
    api = testApi(db, options);
  });
  afterAll(async () => {
    await db?.$client.end();
    await testDb?.drop();
  });
  beforeEach(async () => {
    options.userStorageMaxBytes = 100;
    people++;
    pia = await addPerson(testDb, `Pia${people}`, "publisher", [team]);
    quin = await addPerson(testDb, `Quin${people}`, "publisher", [team]);
  });

  it("counts an upload from its start, and refuses one too many", async () => {
    expect(await storage(pia)).toEqual({ used: 0, unused: 0, limit: 100, unusedDays: null });
    const id = await begun(pia, 60);
    expect(await used(pia)).toBe(60);
    const second = await begin(pia, 41);
    expect(code(second)).toBe(refused);
    expect(second.body).toEqual({
      error: "storage_limit",
      message:
        "There is not enough room for this: you use 60 bytes of 100 bytes. Delete files you no longer need, then try again.",
      limit: 100,
      used: 60,
    });
    // Nothing of it stays, and nobody else is concerned.
    expect(await used(pia)).toBe(60);
    expect(code(await begin(quin, 100))).toBe("ok");
    // Exactly full is allowed.
    const rest = await begun(pia, 40);
    expect(code(await complete(pia, id))).toBe("ok");
    expect(code(await complete(pia, rest))).toBe("ok");
    expect(await storage(pia)).toEqual({ used: 100, unused: 0, limit: 100, unusedDays: null });
    // A load that failed keeps its file; deleting it frees the room.
    await sql("update karta.uploads set status = 'failed' where id = $1", [id]);
    await sql("update karta.jobs set status = 'failed' where upload_id = $1", [id]);
    // Now it is a file that no layer uses and no job reads (D-258).
    expect(await storage(pia)).toEqual({ used: 100, unused: 60, limit: 100, unusedDays: null });
    expect(await used(pia)).toBe(100);
    expect(code(await send(pia, `/uploads/${id}`, { method: "DELETE" }))).toBe("ok");
    expect(await used(pia)).toBe(40);
  });

  it("lets only one of several through at the same moment", async () => {
    for (let round = 0; round < 5; round++) {
      const who = await addPerson(testDb, `Two${people}-${round}`, "publisher", [team]);
      const answers = await Promise.all([60, 60, 60, 60].map((size) => begin(who, size)));
      expect(answers.map(code).sort()).toEqual([refused, refused, refused, "ok"]);
      expect(await used(who)).toBe(60);
    }
  });

  it("holds an upload to the size that was announced", async () => {
    const { id } = (await begin(pia, 10)).body.upload;
    api.storage.objects.set(await keyOf(id), 500);
    expect(code(await complete(pia, id))).toBe("409 upload_incomplete");
    expect(await used(pia)).toBe(10);
    // The larger file is deleted, and the right one can still be sent.
    expect(api.storage.objects.has(await keyOf(id))).toBe(false);
    expect(await statusOf(id)).toBe("pending");

    // In parts, the file is deleted: then it no longer counts, though its record stays.
    options.userStorageMaxBytes = 10 * MULTIPART_THRESHOLD;
    const big = await begin(pia, MULTIPART_THRESHOLD + 1);
    const upload = big.body.upload;
    api.storage.completedSize = 2 * MULTIPART_THRESHOLD;
    const parts = Array.from({ length: big.body.partCount }, (_, i) => ({
      partNumber: i + 1,
      etag: "e",
    }));
    expect(code(await complete(pia, upload.id, { parts }))).toBe("409 upload_incomplete");
    expect(await statusOf(upload.id)).toBe("failed");
    expect(await used(pia)).toBe(10);

    // While storage can't delete it, it is there and counts.
    const stuck = (await begin(pia, MULTIPART_THRESHOLD + 1)).body.upload;
    api.storage.beforeDelete = () => {
      throw new Error("storage is down");
    };
    expect(code(await complete(pia, stuck.id, { parts }))).toBe("409 upload_incomplete");
    api.storage.beforeDelete = undefined;
    api.storage.completedSize = undefined;
    expect(await statusOf(stuck.id)).toBe("failed");
    expect(await used(pia)).toBe(10 + MULTIPART_THRESHOLD + 1);
    expect(code(await send(pia, `/uploads/${stuck.id}`, { method: "DELETE" }))).toBe("ok");
    expect(await used(pia)).toBe(10);
  });

  it("gives the room back when an upload is aborted or abandoned", async () => {
    const id = await begun(pia, 80);
    expect(code(await begin(pia, 80))).toBe(refused);
    expect(code(await post(pia, `/uploads/${id}/abort`))).toBe("ok");
    expect(await used(pia)).toBe(0);
    await begun(pia, 80);
    await api.uploads.abortAbandoned({ olderThanMs: -1000 });
    expect(await used(pia)).toBe(0);
  });

  /** What the clean-up of late files does once every address has ended. */
  async function anHourLater(): Promise<void> {
    await sql("update karta.send_addresses set ends_at = ends_at - interval '90 minutes'");
    await api.uploads.deleteLateFiles();
  }
  const tooMuchLate =
    "Files you deleted a moment ago still take room for a while. Try again in about an hour and a half.";

  it("holds what comes late to three times the limit, with what is used", async () => {
    // Aborted, or completed and then deleted: a file can come back to either address.
    const keys: string[] = [];
    for (const how of ["abort", "delete", "abort"]) {
      const id = await begun(pia, 90);
      keys.push(await keyOf(id));
      if (how === "abort") expect(code(await post(pia, `/uploads/${id}/abort`))).toBe("ok");
      else {
        expect(code(await complete(pia, id))).toBe("ok");
        await sql("update karta.jobs set status = 'failed' where upload_id = $1", [id]);
        expect(code(await send(pia, `/uploads/${id}`, { method: "DELETE" }))).toBe("ok");
      }
      expect(await used(pia)).toBe(0);
      api.storage.objects.set(keys.at(-1) ?? "", 90);
    }
    const answer = await begin(pia, 31);
    expect(code(answer)).toBe(refused);
    expect(answer.body).toEqual({
      error: "storage_limit",
      message: tooMuchLate,
      limit: 100,
      used: 0,
    });
    expect(code(await begin(pia, 30))).toBe("ok");
    expect(code(await begin(pia, 1))).toBe(refused);
    // Nobody else is concerned, and what is really used comes first.
    expect(code(await begin(quin, 100))).toBe("ok");
    expect((await begin(pia, 71)).body.message).toContain("you use 30 bytes of 100 bytes");

    await anHourLater();
    expect(keys.filter((key) => api.storage.objects.has(key))).toEqual([]);
    expect(code(await begin(pia, 70))).toBe("ok");
  });

  it("holds late photos and zips to the same, however their record went", async () => {
    const layer = await photoLayer();
    const at = (id: string) => `/layers/${layer.id}/attachments/${id}`;
    const forGood = await sentPhoto(pia, layer, 90);
    expect(code(await send(pia, `${at(forGood)}?forGood=true`, { method: "DELETE" }))).toBe("ok");
    // Another size than was said: the record goes at once.
    const other = await sentPhoto(pia, layer, 60);
    api.storage.objects.set(`attachments/${layer.id}/${other}/original`, 61);
    expect(code(await post(pia, `${at(other)}/complete`))).toBe("409 size_differs");
    // The worker gives up a zip.
    const zip = await post(pia, `/layers/${layer.id}/attachment-imports`, {
      data: layer.data,
      filename: "a.zip",
      size: 60,
      contentType: "application/zip",
    });
    await sql("delete from karta.attachment_imports where id = $1", [zip.body.import.id]);
    await sql("update karta.uploads set status = 'aborted' where id = $1", [zip.body.upload.id]);
    expect(await used(pia)).toBe(0);
    // Late are 210. A photo may come again to its address while it is there, so it counts there too.
    expect((await beginPhoto(pia, layer, 46)).body.message).toBe(tooMuchLate);
    const refusedOne = await sentPhoto(pia, layer, 45);
    await sql("update karta.attachments set status = 'failed' where id = $1", [refusedOne]);
    expect(await used(pia)).toBe(45);
    const key = `attachments/${layer.id}/${forGood}/original`;
    api.storage.objects.set(key, 90);
    await anHourLater();
    expect(api.storage.objects.has(key)).toBe(false);
    expect(api.storage.objects.has(`attachments/${layer.id}/${refusedOne}/original`)).toBe(true);
    expect(code(await beginPhoto(pia, layer, 55))).toBe("ok");
  });

  it("completes what was let in, whatever may come late since", async () => {
    const layer = await photoLayer();
    const photo = await sentPhoto(pia, layer, 90);
    const [file, second] = [await begun(pia, 5), await sentPhoto(pia, layer, 5)];
    expect(code(await post(pia, `/layers/${layer.id}/attachments/${photo}/complete`))).toBe("ok");
    // Ready, a photo has a new key, and its old address stands alone.
    await sql(
      "update karta.attachments set status = 'ready', kind = 'pdf', original_key = $2 where id = $1",
      [photo, `attachments/${layer.id}/${photo}/new`],
    );
    await sql(
      `insert into karta.send_addresses (storage_key, counts_for, size, ends_at)
       values ($1, $2, 200, now() + interval '1 hour')`,
      [`uploads/late-${pia.id}`, pia.id],
    );
    expect(await used(pia)).toBe(100);
    options.userStorageMaxBytes = 101;
    expect((await begin(pia, 1)).body.message).toBe(tooMuchLate);
    expect(code(await complete(pia, file))).toBe("ok");
    expect(code(await post(pia, `/layers/${layer.id}/attachments/${second}/complete`))).toBe("ok");
  });

  it("gives nobody more than 20,000 addresses at once, admins included", async () => {
    options.userStorageMaxBytes = undefined;
    const add = (who: CurrentUser, n: number) =>
      sql(
        `insert into karta.send_addresses (storage_key, counts_for, size, ends_at)
         select gen_random_uuid()::text, $1, 0, now() from generate_series(1, $2::int)`,
        [who.id, n],
      );
    const boss = await addPerson(testDb, `Boss${people}`, "admin");
    await add(boss, 19_999);
    expect(code(await begin(boss, 1))).toBe("ok");
    const answer = await begin(boss, 1);
    expect(code(answer)).toBe(refused);
    expect(answer.body).toEqual({ error: "storage_limit", message: tooMuchLate });
    expect(code(await beginPhoto(boss, await photoLayer(), 1))).toBe(refused);
    expect(code(await begin(pia, 1))).toBe("ok");
    // Those the clean-up has been to don't count.
    await sql("update karta.send_addresses set cleaned_at = now() where counts_for = $1", [
      boss.id,
    ]);
    expect(code(await begin(boss, 1))).toBe("ok");
  });

  it("deletes the picture of a layer or map with it", async () => {
    const { id } = await addUploadLayer(testDb);
    const map = await post(ada, "/maps", { title: "Short-lived" });
    expect(map.status, JSON.stringify(map.body)).toBe(201);
    const pictures = () => [...api.storage.objects.keys()].filter((k) => k.startsWith("thumb"));
    for (const path of [`/layers/${id}`, `/maps/${map.body.map.id}`]) {
      const res = await api.app.request(`/api${path}/thumbnail`, {
        method: "PUT",
        headers: { origin: TEST_APP_URL, "x-test-user": ada.id, "content-type": "image/png" },
        body: new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      });
      expect(res.status).toBe(200);
      expect(pictures()).toHaveLength(1);
      expect(code(await send(ada, path, { method: "DELETE" }))).toBe("ok");
      expect(pictures()).toEqual([]);
    }
  });

  it("has no limit for admins, by the role they have now", async () => {
    expect(code(await begin(ada, 5000))).toBe("ok");
    expect(await storage(ada)).toEqual({ used: 5000, unused: 0, limit: null, unusedDays: null });
    await sql("update karta.users set role = 'admin' where id = $1", [pia.id]);
    expect(code(await begin(pia, 500))).toBe("ok");
    await sql("update karta.users set role = 'publisher' where id = $1", [pia.id]);
    expect(await storage(pia)).toEqual({ used: 500, unused: 0, limit: 100, unusedDays: null });
    expect(code(await begin(pia, 1))).toBe(refused);
  });

  it("has none for anyone while the setting is unset", async () => {
    options.userStorageMaxBytes = undefined;
    expect(code(await begin(pia, 5000))).toBe("ok");
    expect(await storage(pia)).toEqual({ used: 5000, unused: 0, limit: null, unusedDays: null });
    expect((await send(ada, "/users")).body.limit).toBeNull();
  });

  it("refuses to complete after the limit was lowered, and does once there is room", async () => {
    const old = await begun(pia, 50);
    expect(code(await complete(pia, old))).toBe("ok");
    const id = await begun(pia, 40);
    options.userStorageMaxBytes = 60;
    const answer = await complete(pia, id);
    expect(code(answer)).toBe(refused);
    expect(answer.body).toMatchObject({ limit: 60, used: 50 });
    expect(await statusOf(id)).toBe("pending");
    expect(await sql("select id from karta.jobs where upload_id = $1", [id])).toEqual([]);
    // Nothing is deleted. It counts for its uploader, also when an admin completes it.
    expect(await used(pia)).toBe(90);
    const byAdmin = await complete(ada, id);
    expect(code(byAdmin)).toBe(refused);
    // How much it is, is the uploader's to know.
    expect(byAdmin.body.limit).toBe(60);
    expect(byAdmin.body).not.toHaveProperty("used");
    expect(byAdmin.body.message).toContain("the person it counts for");
    await sql("update karta.jobs set status = 'failed' where upload_id = $1", [old]);
    expect(code(await send(pia, `/uploads/${old}`, { method: "DELETE" }))).toBe("ok");
    expect(code(await complete(pia, id))).toBe("ok");
  });

  it("counts photos and PDFs for who added them, until they are gone for good", async () => {
    const layer = await photoLayer();
    const id = await sentPhoto(pia, layer, 60);
    const at = `/layers/${layer.id}/attachments/${id}`;
    expect(await used(pia)).toBe(60);
    expect(code(await beginPhoto(pia, layer, 41))).toBe(refused);
    expect(code(await begin(pia, 41))).toBe(refused);

    options.userStorageMaxBytes = 50;
    expect(code(await post(pia, `${at}/complete`))).toBe(refused);
    options.userStorageMaxBytes = 100;
    expect(code(await post(pia, `${at}/complete`))).toBe("ok");
    await sql("update karta.attachments set status = 'ready', kind = 'pdf' where id = $1", [id]);

    // Deleted by someone else, it still counts; so restoring it needs no room.
    expect(code(await send(quin, at, { method: "DELETE" }))).toBe("ok");
    expect(await used(pia)).toBe(60);
    options.userStorageMaxBytes = 10;
    expect(code(await post(pia, `${at}/restore`))).toBe("ok");
    options.userStorageMaxBytes = 100;
    expect(await used(pia)).toBe(60);

    // With its layer gone it waits for the clean-up, and counts until then.
    await sql("delete from karta.layers where id = $1", [layer.id]);
    expect(await used(pia)).toBe(60);
    await sql("delete from karta.attachments where id = $1", [id]);
    expect(await used(pia)).toBe(0);

    const other = await photoLayer();
    const gone = await sentPhoto(pia, other, 30);
    const forGood = `/layers/${other.id}/attachments/${gone}?forGood=true`;
    expect(code(await send(pia, forGood, { method: "DELETE" }))).toBe("ok");
    expect(await used(pia)).toBe(0);
  });

  it("counts a refused photo until its row goes, which a caption doesn't put off", async () => {
    const layer = await photoLayer();
    const [failed, pending] = [await sentPhoto(pia, layer, 20), await sentPhoto(pia, layer, 30)];
    const at = (id: string) => `/layers/${layer.id}/attachments/${id}`;
    expect(code(await post(pia, `${at(failed)}/complete`))).toBe("ok");
    await sql("update karta.attachments set status = 'failed' where id = $1", [failed]);
    const caption = async (id: string) =>
      code(await send(pia, at(id), { method: "PATCH", body: { caption: "x" } }));
    expect(await caption(failed)).toBe("404 attachment_not_found");
    expect(await caption(pending)).toBe("404 attachment_not_found");
    expect(await used(pia)).toBe(50);
    await sql("delete from karta.attachments where id = $1", [failed]);
    expect(await used(pia)).toBe(30);
  });

  it("counts a zip of photos until it is gone, or the photos still to come when they are more", async () => {
    const layer = await photoLayer();
    const at = `/layers/${layer.id}/attachment-imports`;
    const zip = (size: number) =>
      post(pia, at, { data: layer.data, filename: "a.zip", size, contentType: "application/zip" });
    expect(code(await zip(101))).toBe(refused);
    expect(await sql("select id from karta.attachment_imports")).toEqual([]);

    const made = await zip(80);
    const { id } = made.body.import;
    const uploadId = made.body.upload.id;
    api.storage.objects.set(await keyOf(uploadId), 80);
    options.userStorageMaxBytes = 70;
    expect(code(await post(pia, `${at}/${id}/complete`))).toBe(refused);
    options.userStorageMaxBytes = 250;
    expect(code(await post(pia, `${at}/${id}/complete`))).toBe("ok");
    // 100 bytes each: two are for a feature, one is not.
    for (const [n, path] of ["A.pdf", "B.pdf", "Z.pdf"].entries()) {
      await importFile(testDb, id, n, path);
    }
    await sql("update karta.attachment_imports set status = 'preview' where id = $1", [id]);
    await begun(pia, 60);
    const chosen = { field: "name", way: "name_has_value" };
    const { fingerprint } = (await send(pia, `${at}/${id}/preview?field=name&way=name_has_value`))
      .body.preview;
    const start = (as: CurrentUser) => post(as, `${at}/${id}/start`, { ...chosen, fingerprint });

    // 60 and the zip are used, and 200 would come instead of its 80.
    expect(await used(pia)).toBe(140);
    const answer = await start(pia);
    expect(code(answer)).toBe(refused);
    expect(answer.body).toMatchObject({ limit: 250, used: 140 });
    const states = await sql(
      "select status from karta.attachment_import_files where import_id = $1",
      [id],
    );
    expect(states.map((s) => s.status)).toEqual(["found", "found", "found"]);

    // Fits now, though the zip and the photos together would not. A colleague may start it.
    options.userStorageMaxBytes = 260;
    expect(code(await start(quin))).toBe("ok");
    expect([await used(pia), await used(quin)]).toEqual([260, 0]);
    // What is still to be added keeps its room.
    expect(code(await begin(pia, 1))).toBe(refused);

    const add = (n: number) =>
      sql(
        `with f as (
         update karta.attachment_import_files set status = 'added'
         where import_id = $1 and n = $2 returning *)
       insert into karta.attachments (layer_id, source_table, id_column, feature_id, filename,
         content_type, size, original_key, kind, status, position, created_by, import_id)
       select i.layer_id, i.source_table, i.id_column, f.feature_id, f.path, 'application/pdf',
         f.size, gen_random_uuid()::text, 'pdf', 'ready', 0, i.created_by, i.id
       from f join karta.attachment_imports i on i.id = f.import_id`,
        [id, n],
      );
    await add(0);
    expect(await used(pia)).toBe(260);
    // Nothing more to come, but the zip is still there: never more than was agreed to.
    await add(1);
    expect(await used(pia)).toBe(260);
    // A zip larger than its photos counts whole until it is gone.
    const zipSize = (size: number) =>
      sql("update karta.uploads set size = $2 where id = $1", [uploadId, size]);
    await zipSize(250);
    expect(await used(pia)).toBe(310);
    await zipSize(80);
    expect(code(await post(quin, `${at}/${id}/stop`))).toBe("ok");
    expect(api.storage.objects.has(await keyOf(uploadId))).toBe(false);
    expect(await used(pia)).toBe(260);
  });

  it("counts the files that were there before the limit, by its migration", async () => {
    const { id: layerId } = await addUploadLayer(testDb);
    const add = async (status: string, error: string | null, by: string | null, of?: string) => {
      const [made] = await sql(
        `insert into karta.uploads
           (storage_key, filename, size, content_type, status, error, uploaded_by, schedule_layer_id)
         values (gen_random_uuid()::text, 'a.csv', 10, 'text/csv', $1, $2, $3, $4) returning id`,
        [status, error, by, of ?? null],
      );
      return made.id as string;
    };
    await sql(
      `insert into karta.layer_schedules (layer_id, url, every, set_by)
       values ($1, 'https://example.test/a.csv', 'day', $2)`,
      [layerId, quin.id],
    );
    const sent = await add("done", null, pia.id);
    const broken = await add("failed", "The file could not be read.", pia.id);
    const noFile = await add("failed", "The stored file has 5 bytes; 10 were declared.", pia.id);
    const fetched = await add("done", null, null, layerId);
    const migration = readFileSync(
      new URL("../../migrations/0048_storage_limit.sql", import.meta.url),
      "utf8",
    );
    const updates = migration
      .split("--> statement-breakpoint")
      .filter((statement) => /^(UPDATE|INSERT) /m.test(statement));
    expect(updates).toHaveLength(4);
    // Addresses that are open at the upgrade: of one file, given out within the hour.
    await sql("update karta.uploads set part_size = 5 where id = $1", [noFile]);
    await sql("update karta.uploads set created_at = now() - interval '61 minutes' where id = $1", [
      broken,
    ]);
    const layer = await photoLayer();
    const photo = await sentPhoto(pia, layer, 7);
    await sql(
      "update karta.attachments set status = 'ready', kind = 'pdf', original_key = 'moved' where id = $1",
      [photo],
    );
    await sql("delete from karta.send_addresses");
    for (const statement of updates) await sql(statement);
    const rows = await sql("select id, counts_for from karta.uploads where id = any($1)", [
      [sent, broken, noFile, fetched],
    ]);
    const countsFor = new Map(rows.map((r) => [r.id, r.counts_for]));
    expect([sent, broken, noFile, fetched].map((id) => countsFor.get(id))).toEqual([
      pia.id,
      pia.id,
      null,
      quin.id,
    ]);
    const keys = await sql("select id, storage_key from karta.uploads where id = any($1)", [
      [sent, broken, noFile, fetched],
    ]);
    const open = await sql(
      `select storage_key, counts_for, size::int, ends_at > now() + interval '59 minutes' as open
       from karta.send_addresses`,
    );
    const at = (key: string) => open.find((a) => a.storage_key === key);
    const uploadAt = (id: string) => at(keys.find((k) => k.id === id)?.storage_key);
    expect(uploadAt(sent)).toMatchObject({ counts_for: pia.id, size: 10, open: true });
    expect([broken, noFile, fetched].map(uploadAt)).toEqual([undefined, undefined, undefined]);
    expect(at(`attachments/${layer.id}/${photo}/original`)).toMatchObject({
      counts_for: pia.id,
      size: 7,
      open: true,
    });
    expect(at("moved")).toBeUndefined();
  });

  it("shows everyone's storage to admins, and forgets it with the person", async () => {
    const id = await begun(pia, 30);
    await begun(quin, 20);
    const res = await send(ada, "/users");
    expectDocumented("listUsers", 200, res.body);
    expect(res.body.limit).toBe(100);
    const of = (who: CurrentUser) => res.body.users.find((u: Json) => u.id === who.id)?.storageUsed;
    expect([of(pia), of(quin)]).toEqual([30, 20]);

    expect(code(await complete(pia, id))).toBe("ok");
    expect(code(await send(ada, `/users/${pia.id}`, { method: "DELETE" }))).toBe("ok");
    const [left] = await sql("select counts_for, uploaded_by from karta.uploads where id = $1", [
      id,
    ]);
    expect(left).toEqual({ counts_for: null, uploaded_by: null });
    expect(await used(quin)).toBe(20);
  });
});
