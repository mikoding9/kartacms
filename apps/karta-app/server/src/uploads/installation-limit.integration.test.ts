/**
 * The storage limit of a whole installation (D-263) through /api, over PostgreSQL, and the
 * figures that say what it stores. The worker is played by SQL. The limit per person:
 * limit.integration.test.ts. Files that schedules fetch: schedules.integration.test.ts.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { CurrentUser } from "../auth/guard.js";
import { createDb, type Db } from "../db/client.js";
import { setupDatabase } from "../db/setup.js";
import { createSourceReader, databaseSources } from "../metrics/database.js";
import { metricsText } from "../metrics/text.js";
import { API_GROUP } from "../openapi/groups.js";
import { bytesLeft, roomFields } from "../recipes/retry.js";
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
import { installationUsed, sizeText } from "./limit.js";

/** The route's description names the refusal. */
function expectNamed(operationId: string): void {
  const route = API_GROUP.routes.find((r) => r.operationId === operationId);
  expect(route?.errors?.map((e) => `${e.status} ${e.code}`)).toContain(
    "409 installation_storage_limit",
  );
}

// biome-ignore lint/suspicious/noExplicitAny: response bodies are checked field by field.
type Json = any;
type Answer = { status: number; body: Json };

describe.skipIf(!adminUrl)("the storage limit of the installation (integration, D-263)", () => {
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
  /** What the tests before have left. */
  let base = 0;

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
  const full = "409 installation_storage_limit";
  const own = "409 storage_limit";

  /** So many bytes more than there are now may be stored. */
  const leave = (bytes: number) => {
    options.storageMaxBytes = base + bytes;
  };
  /** What the tests of this run have added. */
  const added = async () => (await installationUsed(db)) - base;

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
  const complete = (as: CurrentUser, id: string) => post(as, `/uploads/${id}/complete`);
  /** As when its load failed: then it can be deleted. */
  async function remove(as: CurrentUser, id: string): Promise<void> {
    await sql("update karta.jobs set status = 'failed' where upload_id = $1", [id]);
    expect(code(await send(as, `/uploads/${id}`, { method: "DELETE" }))).toBe("ok");
  }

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
    options.userStorageMaxBytes = undefined;
    options.storageMaxBytes = undefined;
    people++;
    pia = await addPerson(testDb, `Pia${people}`, "publisher", [team]);
    quin = await addPerson(testDb, `Quin${people}`, "publisher", [team]);
    // No address of an earlier test is late in this one.
    await sql("delete from karta.send_addresses");
    base = await installationUsed(db);
  });

  it("says nothing of itself and refuses nothing while the setting is unset", async () => {
    expect(code(await begin(pia, 5000))).toBe("ok");
    expect(code(await begin(ada, 5000))).toBe("ok");
    const mine = await send(pia, "/me/storage");
    expectDocumented("getMyStorage", 200, mine.body);
    expect(mine.body).toEqual({ used: 5000, unused: 0, limit: null, unusedDays: null });
    const figures = await send(ada, "/storage");
    expectDocumented("getStorageUse", 200, figures.body);
    expect(figures.body.limit).toBeNull();
    expect(figures.body.used).toBe(base + 10_000);
  });

  it("refuses an admin and anyone else alike, exactly past the limit", async () => {
    leave(100);
    const first = await begun(pia, 60);
    for (const who of [ada, quin, pia]) {
      const answer = await begin(who, 41);
      expect(code(answer)).toBe(full);
      expectNamed("createUpload");
      expect(answer.body).toEqual({
        error: "installation_storage_limit",
        message: `This file does not fit: the installation has ${sizeText(40)} left of its ${sizeText(base + 100)}. Deleting files that are no longer needed makes room.`,
        limit: base + 100,
        used: base + 60,
      });
    }
    // Nothing of a refused one stays.
    expect(await added()).toBe(60);
    // Exactly full is allowed, for an admin as for anyone.
    const rest = await begun(ada, 40);
    // Only now is it full, and only now do the words say so.
    const none = await begin(quin, 1);
    expect(code(none)).toBe(full);
    expect(none.body).toEqual({
      error: "installation_storage_limit",
      message: `This file does not fit: the installation is full. All its people together can store ${sizeText(base + 100)}. Deleting files that are no longer needed makes room.`,
      limit: base + 100,
      used: base + 100,
    });
    expect(code(await complete(pia, first))).toBe("ok");
    expect(code(await complete(ada, rest))).toBe("ok");
    // Each sees the one number, and nothing of what the others use.
    for (const who of [pia, quin, ada]) {
      const mine = await send(who, "/me/storage");
      expectDocumented("getMyStorage", 200, mine.body);
      expect(mine.body.installation).toEqual({ used: base + 100, limit: base + 100 });
      expect(mine.body.limit).toBeNull();
    }
    expect((await send(quin, "/me/storage")).body.used).toBe(0);
    // What is there can be read, and deleting makes room for anyone.
    expect((await send(pia, `/uploads/${first}`)).status).toBe(200);
    expect(code(await send(pia, "/uploads"))).toBe("ok");
    await remove(ada, rest);
    expect(code(await begin(quin, 40))).toBe("ok");
    expect(code(await begin(quin, 1))).toBe(full);
  });

  it("holds beside the limit of each person: a file must fit in both", async () => {
    options.userStorageMaxBytes = 50;
    leave(80);
    // The person's own comes first: it is the one that they can do something about.
    expect(code(await begin(pia, 51))).toBe(own);
    // Where both refuse too, as the panel's check says (it asks in the same order).
    const both = await begin(pia, 81);
    expect(code(both)).toBe(own);
    expect(both.body.message).toContain("you use 0 B of 50 B");
    expect(code(await begin(pia, 50))).toBe("ok");
    expect(code(await begin(quin, 31))).toBe(full);
    expect(code(await begin(quin, 30))).toBe("ok");
    // An admin has no limit of their own, and this one.
    expect(code(await begin(ada, 1))).toBe(full);
    leave(5000);
    expect(code(await begin(ada, 4000))).toBe("ok");
    expect(code(await begin(quin, 21))).toBe(own);
  });

  it("lets only one of several people through at the same moment", async () => {
    for (let round = 0; round < 5; round++) {
      base = await installationUsed(db);
      leave(100);
      const four = await Promise.all(
        [0, 1, 2].map((n) => addPerson(testDb, `Four${people}-${round}-${n}`, "publisher", [team])),
      );
      const answers = await Promise.all([ada, ...four].map((who) => begin(who, 60)));
      expect(answers.map(code).sort()).toEqual(["ok", full, full, full].sort());
      expect(await added()).toBe(60);
    }
  });

  it("counts what is nobody's, what is under way, and nothing that was aborted", async () => {
    const [done, pending, aborted] = [
      await begun(pia, 30),
      await begun(pia, 20),
      await begun(pia, 7),
    ];
    expect(code(await complete(pia, done))).toBe("ok");
    expect(code(await post(pia, `/uploads/${aborted}/abort`))).toBe("ok");
    const byAdmin = await begun(ada, 11);
    expect(await added()).toBe(61);
    // A person who is deleted leaves their files, and the installation still stores them.
    expect(code(await send(ada, `/users/${pia.id}`, { method: "DELETE" }))).toBe("ok");
    expect(
      await sql("select counts_for from karta.uploads where id = any($1)", [[done, pending]]),
    ).toEqual([{ counts_for: null }, { counts_for: null }]);
    expect(await added()).toBe(61);
    leave(61);
    expect(code(await begin(quin, 1))).toBe(full);
    expect(code(await post(ada, `/uploads/${byAdmin}/abort`))).toBe("ok");
    expect(code(await begin(quin, 11))).toBe("ok");
  });

  it("counts photos, pictures on maps' pages and made layers, each as its kind", async () => {
    const before = (await send(ada, "/storage")).body;
    const layer = await photoLayer();
    const photo = await sentPhoto(pia, layer, 60);
    await begun(quin, 25);
    const map = await post(ada, "/maps", { title: "With a picture" });
    await sql(
      "insert into karta.map_images (name, map_id, size, created_by) values ($1, $2, 9, $3)",
      [`${map.body.map.id}.png`, map.body.map.id, ada.id],
    );
    // A layer made from others, and one that was kept as it is.
    const [made, kept] = [await addUploadLayer(testDb), await addUploadLayer(testDb)];
    await sql(
      `insert into karta.recipes (layer_id, recipe, owner_id, bytes) values ($1, '{}', null, 400)`,
      [made.id],
    );
    await sql("insert into karta.kept_layers (layer_id, owner_id, bytes) values ($1, $2, 50)", [
      kept.id,
      quin.id,
    ]);
    // Tiles, an export and the smaller versions of the photo: stored, but they don't count.
    await sql(
      `insert into karta.builds (id, layer_id, format, storage_key, size, min_zoom, max_zoom, tiles_key, tiles_size, tile_encoding, superseded_at)
       values (gen_random_uuid(), $1, 'pmtiles', gen_random_uuid()::text, 1000, 0, 5, null, null, null, null),
              (gen_random_uuid(), $1, 'cog', gen_random_uuid()::text, 2000, 0, 5, gen_random_uuid()::text, 300, 'image', now())`,
      [made.id],
    );
    await sql(
      "update karta.attachments set status = 'ready', kind = 'pdf', versions_size = 15 where id = $1",
      [photo],
    );

    const figures = await send(ada, "/storage");
    expectDocumented("getStorageUse", 200, figures.body);
    const more = (path: (body: Json) => number) => path(figures.body) - path(before);
    expect(more((b) => b.used)).toBe(60 + 25 + 9 + 400 + 50);
    expect(more((b) => b.counted.uploads)).toBe(25);
    expect(more((b) => b.counted.attachments)).toBe(60);
    expect(more((b) => b.counted.mapPictures)).toBe(9);
    expect(more((b) => b.counted.madeLayers)).toBe(450);
    expect(figures.body.used).toBe(
      Object.values<number>(figures.body.counted).reduce((sum, bytes) => sum + bytes, 0),
    );
    expect(more((b) => b.objects.uploads)).toBe(25);
    expect(more((b) => b.objects.builds)).toBe(1000);
    expect(more((b) => b.objects.replacedBuilds)).toBe(2300);
    expect(more((b) => b.objects.attachments)).toBe(60);
    expect(more((b) => b.objects.attachmentVersions)).toBe(15);
    expect(more((b) => b.objects.mapPictures)).toBe(9);
    expect(figures.body.objects.exports).toBe(before.objects.exports);
    expect(figures.body.database).toBeGreaterThan(1024 ** 2);
    expect(figures.body.limit).toBeNull();
    // For admins only.
    expect(code(await send(pia, "/storage"))).toBe("403 admin_required");

    // The same figures for a monitor, as the runtime role reads them.
    const scrape = async (storageMaxBytes?: number) =>
      metricsText(
        await createSourceReader(databaseSources(db, { storageMaxBytes, storageRefreshMs: 0 }), {
          log: console.warn,
        })(),
      );
    const text = await scrape(base + 5000);
    const { counted, objects, database } = figures.body;
    expect(text).toContain(`karta_storage_limit_bytes ${base + 5000}\n`);
    expect(text).toContain(`karta_storage_counted_bytes{kind="uploads"} ${counted.uploads}\n`);
    expect(text).toContain(
      `karta_storage_counted_bytes{kind="attachments"} ${counted.attachments}\n`,
    );
    expect(text).toContain(
      `karta_storage_counted_bytes{kind="map_pictures"} ${counted.mapPictures}\n`,
    );
    expect(text).toContain(
      `karta_storage_counted_bytes{kind="made_layers"} ${counted.madeLayers}\n`,
    );
    expect(text).toContain(
      `karta_storage_objects_bytes{kind="replaced_builds"} ${objects.replacedBuilds}\n`,
    );
    expect(text).toContain(`karta_storage_objects_bytes{kind="attachment_versions"} 15\n`);
    expect(text).toMatch(/karta_database_size_bytes \d{7,}\n/);
    expect(Number(/karta_database_size_bytes (\d+)/.exec(text)?.[1])).toBeGreaterThanOrEqual(
      database,
    );
    expect(text).toContain('karta_metrics_source_up{source="storage"} 1');
    // Without a limit there is no such number, and the rest is as it was.
    const without = await scrape();
    expect(without).not.toContain("karta_storage_limit_bytes");
    expect(without).toContain(`karta_storage_counted_bytes{kind="uploads"} ${counted.uploads}\n`);

    // The made layer's own bytes are not in the way of making it again.
    leave(1000);
    const used = await added();
    expect(await bytesLeft(db, options, ada.id, "self", { ownerId: null, bytes: 400 })).toBe(
      1000 - used + 400,
    );
    expect(await bytesLeft(db, options, ada.id, "self", undefined)).toBe(1000 - used);
    // The job is told whose limit it is, so that a result too large can say so.
    expect(await roomFields(db, options, ada.id, "recipe", undefined)).toEqual({
      max_bytes: 1000 - used,
      max_bytes_of: "installation",
    });
    options.userStorageMaxBytes = 100;
    // The smaller of the two: the person's own, of which 50 are the kept layer.
    expect(await bytesLeft(db, options, quin.id, "self", undefined)).toBe(25);
    expect(await roomFields(db, options, quin.id, "self", undefined)).toEqual({ max_bytes: 25 });
    options.storageMaxBytes = undefined;
    expect(await roomFields(db, options, ada.id, "self", undefined)).toEqual({});
    leave(used);
    await expect(bytesLeft(db, options, ada.id, "recipe", undefined)).rejects.toMatchObject({
      code: "installation_storage_limit",
      message: expect.stringMatching(/^The new data does not fit: the installation is full\./),
    });
    // The person who makes one by hand sends no file either: the same words.
    await expect(bytesLeft(db, options, ada.id, "self", undefined)).rejects.toMatchObject({
      code: "installation_storage_limit",
      message: expect.stringMatching(/^The new data does not fit: the installation is full\./),
    });
  });

  it("keeps the figures of a scrape for a minute, so that scrapes stay cheap", async () => {
    const read = createSourceReader(databaseSources(db), { log: console.warn });
    const counted = async () =>
      /karta_storage_counted_bytes\{kind="uploads"\} (\d+)/.exec(metricsText(await read()))?.[1];
    const first = await counted();
    await begun(pia, 33);
    expect(await counted()).toBe(first);
  });

  it("refuses photos, PDFs and zips of photos, at their start and when they are complete", async () => {
    const layer = await photoLayer();
    const at = (id: string) => `/layers/${layer.id}/attachments/${id}`;
    leave(100);
    expect(code(await beginPhoto(ada, layer, 101))).toBe(full);
    const photo = await sentPhoto(pia, layer, 60);
    const refusedPhoto = await beginPhoto(quin, layer, 41);
    expect(code(refusedPhoto)).toBe(full);
    expectNamed("createAttachment");
    const zip = (as: CurrentUser, size: number) =>
      post(as, `/layers/${layer.id}/attachment-imports`, {
        data: layer.data,
        filename: "a.zip",
        size,
        contentType: "application/zip",
      });
    const refusedZip = await zip(ada, 41);
    expect(code(refusedZip)).toBe(full);
    expectNamed("createAttachmentImport");
    // The limit was lowered since: what was let in waits, and nothing is deleted.
    leave(50);
    const late = await post(pia, `${at(photo)}/complete`);
    expect(code(late)).toBe(full);
    expectNamed("completeAttachment");
    expect(late.body).toMatchObject({ limit: base + 50, used: base });
    expect(await added()).toBe(60);
    leave(60);
    expect(code(await post(pia, `${at(photo)}/complete`))).toBe("ok");
  });

  it("counts a zip of photos as the person's limit does: never more than was agreed to", async () => {
    const layer = await photoLayer();
    const at = `/layers/${layer.id}/attachment-imports`;
    leave(250);
    const made = await post(pia, at, {
      data: layer.data,
      filename: "a.zip",
      size: 80,
      contentType: "application/zip",
    });
    const { id } = made.body.import;
    api.storage.objects.set(await keyOf(made.body.upload.id), 80);
    expect(code(await post(pia, `${at}/${id}/complete`))).toBe("ok");
    for (const [n, path] of ["A.pdf", "B.pdf", "Z.pdf"].entries()) {
      await importFile(testDb, id, n, path);
    }
    await sql("update karta.attachment_imports set status = 'preview' where id = $1", [id]);
    await begun(ada, 60);
    const { fingerprint } = (await send(pia, `${at}/${id}/preview?field=name&way=name_has_value`))
      .body.preview;
    const start = () =>
      post(pia, `${at}/${id}/start`, { field: "name", way: "name_has_value", fingerprint });
    // 60 and the zip are used, and 200 would come instead of its 80.
    expect(await added()).toBe(140);
    const answer = await start();
    expect(code(answer)).toBe(full);
    expectNamed("startAttachmentImport");
    leave(260);
    expect(code(await start())).toBe("ok");
    expect(await added()).toBe(260);
    expect(code(await begin(quin, 1))).toBe(full);
  });

  it("refuses to complete an upload after the limit was lowered, and does once there is room", async () => {
    leave(100);
    const old = await begun(ada, 50);
    expect(code(await complete(ada, old))).toBe("ok");
    const id = await begun(pia, 40);
    leave(60);
    const answer = await complete(pia, id);
    expect(code(answer)).toBe(full);
    expectNamed("completeUpload");
    expect(answer.body).toMatchObject({ limit: base + 60, used: base + 50 });
    // Lowering it deletes nothing.
    expect(await added()).toBe(90);
    expect((await sql("select status from karta.uploads where id = $1", [id]))[0].status).toBe(
      "pending",
    );
    await remove(ada, old);
    expect(code(await complete(pia, id))).toBe("ok");
  });

  it("holds what comes late to three times the limit, of everyone together", async () => {
    // From nothing, so that the sums below are the whole of it.
    await sql(
      `delete from karta.attachments; delete from karta.attachment_imports;
       delete from karta.map_images; delete from karta.recipes; delete from karta.kept_layers;
       delete from karta.uploads;`,
    );
    base = await installationUsed(db);
    expect(base).toBe(0);
    leave(100);
    const tooMuchLate =
      "Files that were deleted a moment ago still take room for a while. Try again in about an hour and a half.";
    // Aborted, each by another person: a file can come back to each address.
    const keys: string[] = [];
    for (const who of [ada, pia, quin]) {
      const id = await begun(who, 90);
      keys.push(await keyOf(id));
      expect(code(await post(who, `/uploads/${id}/abort`))).toBe("ok");
      api.storage.objects.set(keys.at(-1) ?? "", 90);
    }
    expect(await added()).toBe(0);
    // 270 may still come: with what is used, 300 at most.
    const answer = await begin(ada, 31);
    expect(code(answer)).toBe(full);
    expect(answer.body).toEqual({
      error: "installation_storage_limit",
      message: tooMuchLate,
      limit: base + 100,
      used: base,
    });
    expect(code(await begin(pia, 30))).toBe("ok");
    expect(code(await begin(quin, 1))).toBe(full);
    // A file that was let in can be completed all the same.
    const waiting = await sql(
      "select id from karta.uploads where counts_for = $1 and status = 'pending'",
      [pia.id],
    );
    api.storage.objects.set(await keyOf(waiting[0].id), 30);
    expect(code(await complete(pia, waiting[0].id))).toBe("ok");

    await sql("update karta.send_addresses set ends_at = ends_at - interval '90 minutes'");
    await api.uploads.deleteLateFiles();
    expect(keys.filter((key) => api.storage.objects.has(key))).toEqual([]);
    expect(code(await begin(quin, 60))).toBe("ok");
  });
});
