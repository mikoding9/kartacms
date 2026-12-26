/**
 * Many photos from a zip (D-190) through /api, over PostgreSQL: who may, that the
 * start does what the preview said or nothing, and that a photo never lands on
 * another feature. The worker is played by SQL.
 */
import type { RowRule } from "@karta/job-types/row-rule";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { CurrentUser } from "../auth/guard.js";
import { createDb, type Db } from "../db/client.js";
import { setupDatabase } from "../db/setup.js";
import { addUploadLayer, givePermission, TEST_APP_URL, testApi } from "../testing/api.js";
import { importFile } from "../testing/imports.js";
import { expectDocumented } from "../testing/openapi.js";
import { addPerson, addTeam, type TestTeam } from "../testing/people.js";
import { adminUrl, createTestDatabase, type TestDatabase } from "../testing/pg.js";
import { expectWebhookBody } from "../testing/webhooks.js";

const WEST: RowRule = { attr: "region", op: "eq", value: "West" };
const ZIP = { filename: "trees.zip", size: 100, contentType: "application/zip" };
const BY_NAME = { field: "name", way: "name_has_value" };

// biome-ignore lint/suspicious/noExplicitAny: response bodies are checked field by field.
type Json = any;
type Layer = { id: string; table: string };
type Answer = { status: number; body: Json };
type File = string | [path: string, content: string];

describe.skipIf(!adminUrl)("imports of photos (integration)", () => {
  let testDb: TestDatabase;
  let db: Db;
  let api: ReturnType<typeof testApi>;
  let managers: TestTeam;
  let others: TestTeam;
  let readers: TestTeam;
  /** An admin; two who manage the layer. */
  let ada: CurrentUser;
  let eve: CurrentUser;
  let mel: CurrentUser;
  /** Edits the layer without managing it; publishes, but elsewhere. */
  let ned: CurrentUser;
  let oto: CurrentUser;
  let layer: Layer;

  const sql = async (text: string, params?: unknown[]): Promise<Json[]> =>
    (await testDb.query("superuser", text, params)).rows;
  const worker = (text: string, params: unknown[]) => testDb.query("karta_worker", text, params);

  async function send(
    path: string,
    init: { method?: string; as?: CurrentUser; key?: string; body?: unknown } = {},
  ): Promise<Answer> {
    const headers = new Headers();
    if (init.key) headers.set("authorization", `Bearer ${init.key}`);
    else {
      headers.set("origin", TEST_APP_URL);
      headers.set("x-test-user", (init.as ?? eve).id);
    }
    if (init.body !== undefined) headers.set("content-type", "application/json");
    const res = await api.app.request(`/api${path}`, {
      method: init.method ?? "GET",
      headers,
      ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
    });
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : undefined };
  }
  const post = (path: string, body: unknown = {}, as?: CurrentUser) =>
    send(path, { method: "POST", body, ...(as ? { as } : {}) });
  const code = ({ status, body }: Answer) => (status < 400 ? "ok" : `${status} ${body?.error}`);
  const at = (l: Layer, rest = "") => `/layers/${l.id}/attachment-imports${rest}`;

  const tokenOf = async (l = layer): Promise<string> =>
    (await send(`/layers/${l.id}/items/1`, { as: ada })).body.data;

  async function newLayer(): Promise<Layer> {
    const l = await addUploadLayer(testDb);
    await sql("update karta.layers set attachments_enabled = true where id = $1", [l.id]);
    await givePermission(testDb, managers.id, l.id, ["read", "write", "manage"]);
    await givePermission(testDb, readers.id, l.id, ["read", "write"]);
    return l;
  }

  const create = async (l = layer, as?: CurrentUser) =>
    post(at(l), { data: await tokenOf(l), ...ZIP }, as);

  /** A zip on its way, as `create` answers it. */
  async function begun(l = layer): Promise<{ id: string; uploadId: string; key: string }> {
    const made = await create(l);
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    const uploadId = made.body.upload.upload.id;
    return { id: made.body.import.id, uploadId, key: await zipKey(made.body.import.id) };
  }
  const zipKey = async (importId: string): Promise<string> =>
    (
      await sql(
        `select u.storage_key from karta.uploads u
         join karta.attachment_imports i on i.upload_id = u.id where i.id = $1`,
        [importId],
      )
    )[0].storage_key;

  const finishJob = (importId: string, type: string) =>
    sql(
      `update karta.jobs set status = 'succeeded', finished_at = now()
       where type = $2 and payload->>'import_id' = $1`,
      [importId, type],
    );

  /** An import whose zip was read. */
  async function ready(files: File[], l = layer): Promise<string> {
    const { id, key } = await begun(l);
    api.storage.objects.set(key, ZIP.size);
    expect(code(await post(at(l, `/${id}/complete`)))).toBe("ok");
    for (const [n, file] of files.entries()) {
      const [path, content] = typeof file === "string" ? [file, file] : file;
      await importFile(testDb, id, n, path, { content });
    }
    await finishJob(id, "attachment_import_read");
    await worker("update karta.attachment_imports set status = 'preview' where id = $1", [id]);
    return id;
  }

  const preview = async (id: string, query = "", l = layer): Promise<Json> => {
    const res = await send(at(l, `/${id}/preview${query}`));
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    return res.body.preview;
  };
  const start = (id: string, fingerprint: string, l = layer, chosen: object = BY_NAME) =>
    post(at(l, `/${id}/start`), { ...chosen, fingerprint });

  /** Starts as a person who has just seen the preview. */
  async function started(files: File[], l = layer): Promise<string> {
    const id = await ready(files, l);
    const { fingerprint } = await preview(id, "?field=name&way=name_has_value", l);
    expect(code(await start(id, fingerprint, l))).toBe("ok");
    return id;
  }

  /** What the worker adds, file by file, and how the import ends. */
  async function work(id: string): Promise<void> {
    await worker(
      `with f as (
         update karta.attachment_import_files set status = 'added'
         where import_id = $1 and status = 'matched' returning *)
       insert into karta.attachments (layer_id, source_table, id_column, feature_id, filename,
         content_type, size, original_key, kind, status, position, content_hash, import_id)
       select i.layer_id, i.source_table, i.id_column, f.feature_id, f.path, 'application/pdf',
         f.size, gen_random_uuid()::text, 'pdf', 'ready', f.n, f.content_hash, i.id
       from f join karta.attachment_imports i on i.id = f.import_id`,
      [id],
    );
    await worker(
      "update karta.attachment_imports set status = 'done', finished_at = now() where id = $1",
      [id],
    );
    await finishJob(id, "attachment_import");
  }

  /** A PDF added by hand. */
  const byHand = (position: number, hash: string | null = null, l = layer) =>
    sql(
      `insert into karta.attachments (layer_id, source_table, id_column, feature_id, filename,
         content_type, size, original_key, kind, status, position, content_hash)
       values ($1, $2, 'karta_fid', '1', 'x.pdf', 'application/pdf', 1, gen_random_uuid()::text,
         'pdf', 'ready', $3, $4)`,
      [l.id, l.table, position, hash],
    );

  /** The live photos: feature and content. */
  const photos = async (l = layer): Promise<string[]> =>
    (
      await sql(
        `select a.feature_id || ' ' || coalesce(a.content_hash, '?') collate "C" as x
         from karta.attachments a join karta.layers l on l.id = a.layer_id
         where l.id = $1 and a.deleted_at is null and a.source_table = l.source_table order by 1`,
        [l.id],
      )
    ).map((r) => r.x);

  const files = async (id: string): Promise<Record<string, string>> => {
    const res = await send(at(layer, `/${id}/files`));
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expectDocumented("listAttachmentImportFiles", 200, res.body);
    return Object.fromEntries(res.body.files.map((x: Json) => [x.path, x.outcome]));
  };
  const importOf = async (id: string): Promise<Json> =>
    (await send(at(layer, `/${id}`))).body.import;

  /** The worker's swap to a new table with the same numbers. */
  async function replaceData(l: Layer): Promise<void> {
    const next = `${l.table}_n`;
    await testDb.query(
      "karta_worker",
      `create table karta_data.${next} (like karta_data.${l.table} including all);
       insert into karta_data.${next} overriding system value select * from karta_data.${l.table};
       grant select, insert, update, delete on karta_data.${next} to karta_app;`,
    );
    await sql("update karta.layers set source_table = $2 where id = $1", [l.id, next]);
  }

  beforeAll(async () => {
    testDb = await createTestDatabase();
    await setupDatabase({
      migrationDatabaseUrl: testDb.urlFor("karta_owner"),
      dataSchema: "karta_data",
    });
    managers = await addTeam(testDb, "Managers");
    others = await addTeam(testDb, "Others");
    readers = await addTeam(testDb, "Readers");
    ada = await addPerson(testDb, "Ada", "admin");
    eve = await addPerson(testDb, "Eve", "publisher", [managers]);
    mel = await addPerson(testDb, "Mel", "publisher", [managers]);
    ned = await addPerson(testDb, "Ned", "editor", [readers]);
    oto = await addPerson(testDb, "Oto", "publisher", [others]);
    db = createDb(testDb.urlFor("karta_app"), "10s");
    api = testApi(db);
  });
  afterAll(async () => {
    await db?.$client.end();
    await testDb?.drop();
  });
  beforeEach(async () => {
    layer = await newLayer();
  });

  it("goes from the zip to the photos, and tells what became of every file", async () => {
    const made = await create();
    expectDocumented("createAttachmentImport", 201, made.body);
    const { import: one, upload } = made.body;
    expect(one).toMatchObject({
      status: "uploading",
      filename: "trees.zip",
      size: 100,
      field: null,
      data: await tokenOf(),
      progress: null,
      canUndo: false,
      createdBy: { id: eve.id, name: "Eve" },
    });
    expect(upload.method).toBe("single");
    const path = at(layer, `/${one.id}`);
    expect(code(await post(`${path}/complete`))).toBe("409 upload_incomplete");
    expect(code(await send(`${path}/preview`))).toBe("409 import_not_ready");
    expect((await send(`${path}/files`)).body).toEqual({ files: [], total: 0 });

    api.storage.objects.set(await zipKey(one.id), 100);
    const before = api.queue.enqueued.length;
    const [first, second] = await Promise.all([post(`${path}/complete`), post(`${path}/complete`)]);
    expect([first?.status, second?.status]).toEqual([200, 200]);
    expectDocumented("completeAttachmentImport", 200, first?.body);
    expect((await post(`${path}/complete`)).body.import).toMatchObject({
      status: "reading",
      progress: 0,
    });
    expect(api.queue.enqueued.slice(before)).toMatchObject([
      { task: "attachment_import_read", input: { import_id: one.id } },
    ]);

    for (const [n, file] of ["B_1.jpg", "A.jpg", "A_1.jpg", "Z.jpg"].entries()) {
      await importFile(testDb, one.id, n, file);
    }
    await importFile(testDb, one.id, 4, "notes.txt", { unusable: true });
    await finishJob(one.id, "attachment_import_read");
    await worker("update karta.attachment_imports set status = 'preview' where id = $1", [one.id]);

    await sql("update karta.layers set popup_title = 'region' where id = $1", [layer.id]);
    const shown = await preview(one.id);
    expectDocumented("previewAttachmentImport", 200, { preview: shown });
    expect(shown).toMatchObject({
      field: "name",
      way: "name_has_value",
      suggested: true,
      others: [],
      counts: { files: 5, matched: 3, features: 2, unmatched: 1, unusable: 1, several: 0 },
      examples: [
        { path: "A_1.jpg", value: "A", featureId: "1", title: "West" },
        { path: "B_1.jpg", value: "B", featureId: "2", title: "East" },
      ],
    });
    const chosen = await preview(one.id, "?field=name&way=name_has_value");
    expect(chosen).toEqual({ ...shown, suggested: false });
    // The files as the preview matched them, though nothing says how.
    const list = await send(`${path}/files`);
    expectDocumented("listAttachmentImportFiles", 200, list.body);
    expect(list.body.total).toBe(5);
    expect(list.body.files[0]).toMatchObject({ path: "A.jpg", value: "A", featureId: "1" });
    const left = await send(`${path}/files?status=unmatched,unusable&limit=1&offset=1`);
    expect(left.body).toMatchObject({ total: 2, files: [{ path: "notes.txt" }] });

    const go = await start(one.id, shown.fingerprint);
    expectDocumented("startAttachmentImport", 200, go.body);
    expect(go.body.import).toMatchObject({
      status: "importing",
      field: "name",
      way: "name_has_value",
      progress: 0,
      counts: { files: 5, toAdd: 3, added: 0, waiting: 3, unmatched: 1, unusable: 1 },
    });
    expect(code(await start(one.id, shown.fingerprint))).toBe("409 import_not_ready");
    expect(await files(one.id)).toEqual({
      "A.jpg": "waiting",
      "A_1.jpg": "waiting",
      "B_1.jpg": "waiting",
      "Z.jpg": "unmatched",
      "notes.txt": "unusable",
    });
    // Exactly what the preview said: the worker reads it from here.
    expect(
      await sql(
        "select n, status::text, feature_id from karta.attachment_import_files where import_id = $1 order by n",
        [one.id],
      ),
    ).toEqual([
      { n: 0, status: "matched", feature_id: "2" },
      { n: 1, status: "matched", feature_id: "1" },
      { n: 2, status: "matched", feature_id: "1" },
      { n: 3, status: "unmatched", feature_id: null },
      { n: 4, status: "unusable", feature_id: null },
    ]);

    await work(one.id);
    // The zip is gone; its row stays for what may still arrive.
    await worker("update karta.uploads set status = 'aborted' where id = $1 and for_attachments", [
      upload.upload.id,
    ]);
    const done = await importOf(one.id);
    expect(done).toMatchObject({
      status: "done",
      size: null,
      progress: null,
      canUndo: true,
      counts: { added: 3, waiting: 0 },
    });
    expect((Date.parse(done.undoUntil) - Date.parse(done.finishedAt)) / 86_400_000).toBe(30);
    expect(await photos()).toEqual(["1 A.jpg", "1 A_1.jpg", "2 B_1.jpg"]);
    const listed = await send(at(layer));
    expectDocumented("listAttachmentImports", 200, listed.body);
    expect(listed.body.imports).toEqual([done]);
    // The log tells of the start, and not of the steps before it.
    const logged = await sql("select action from karta.audit_events where entity_id = $1", [
      one.id,
    ]);
    expect(logged).toEqual([{ action: "start" }]);
  });

  it("the report says what the field says now of each feature, while it is the same data", async () => {
    const id = await started(["A.jpg", "B.jpg", "Z.jpg"]);
    await work(id);
    const values = async (query = "") => {
      const res = await send(at(layer, `/${id}/files${query}`));
      expect(res.status).toBe(200);
      return res.body.files.map((x: Json) => x.value);
    };
    expect(await values()).toEqual(["A", "B", null]);
    await sql(`update karta_data.${layer.table} set name = 'Oak' where karta_fid = 1`);
    await sql(`delete from karta_data.${layer.table} where karta_fid = 2`);
    expect(await values()).toEqual(["Oak", null, null]);
    expect(await values("?limit=1&offset=1")).toEqual([null]);
    // Gone from the table, and not yet from the catalog.
    await sql(`alter table karta_data.${layer.table} rename column name to label`);
    expect(await values()).toEqual([null, null, null]);
    await sql(`alter table karta_data.${layer.table} rename column label to name`);
    await replaceData(layer);
    expect(await values()).toEqual([null, null, null]);
  });

  it("suggests the field that finds most, and never Karta's own number", async () => {
    await sql(`update karta_data.${layer.table} set region = 'IMG_' || karta_fid || '.jpg'`);
    const id = await ready(["1.jpg", "2.jpg"]);
    // The first field there is, since none finds anything.
    expect(await preview(id)).toMatchObject({ field: "name", counts: { matched: 0 } });
    // It can be chosen.
    expect((await preview(id, "?field=karta_fid")).counts.matched).toBe(2);
    await post(at(layer, `/${id}/stop`));

    const next = await ready(["x/IMG_1.jpg", "IMG_2.jpg", "A.jpg"]);
    expect(await preview(next)).toMatchObject({
      field: "region",
      way: "field_has_name",
      counts: { matched: 2 },
    });
    expect(code(await send(at(layer, `/${next}/preview?field=nope`)))).toBe("404 field_not_found");
    expect(code(await send(at(layer, `/${next}/preview?field=geom`)))).toBe("404 field_not_found");
  });

  describe("a photo never lands on another feature", () => {
    async function seen(): Promise<{ id: string; fingerprint: string }> {
      const id = await ready(["A.jpg", "B.jpg"]);
      return { id, fingerprint: (await preview(id, "?field=name")).fingerprint };
    }

    it.each([
      ["names changed places", "update # set name = case name when 'A' then 'B' else 'A' end"],
      ["a feature was deleted", "delete from # where karta_fid = 1"],
      ["a feature got another's name", "update # set name = 'A'"],
      ["a feature came with a name of another", "insert into # (name) values ('B')"],
    ])("when %s after the preview", async (_name, change) => {
      const { id, fingerprint } = await seen();
      await sql(change.replace("#", `karta_data.${layer.table}`));
      expect(code(await start(id, fingerprint))).toBe("409 preview_changed");
      const [{ n }] = await sql(
        "select count(*)::integer as n from karta.attachment_import_files where import_id = $1 and status <> 'found'",
        [id],
      );
      expect(n).toBe(0);
      expect((await importOf(id)).status).toBe("preview");
      // The next preview is of what is there now.
      const now = await preview(id, "?field=name");
      expect(code(await start(id, now.fingerprint))).toBe(
        now.counts.matched > 0 ? "ok" : "409 nothing_matched",
      );
    });

    it("and starts when only what the preview didn't show has changed", async () => {
      const { id, fingerprint } = await seen();
      await sql(`update karta_data.${layer.table} set region = 'North'`);
      await sql(`insert into karta_data.${layer.table} (name) values ('Other')`);
      expect(code(await start(id, fingerprint))).toBe("ok");
    });

    it("when a feature got photos meanwhile, up to its limit", async () => {
      const { id, fingerprint } = await seen();
      for (let n = 0; n < 3; n++) await byHand(n);
      expect(code(await start(id, fingerprint))).toBe("409 preview_changed");
      expect((await preview(id, "?field=name")).counts).toMatchObject({ matched: 1, overLimit: 1 });
    });

    it("when the field was renamed", async () => {
      const { id, fingerprint } = await seen();
      const [{ attributes }] = await sql("select attributes from karta.layers where id = $1", [
        layer.id,
      ]);
      // The table first, as when it changes behind the catalog's back.
      await sql(`alter table karta_data.${layer.table} rename column name to label`);
      expect(code(await start(id, fingerprint))).toBe("409 preview_changed");
      expect(code(await send(at(layer, `/${id}/preview?field=name`)))).toBe("409 preview_changed");
      const renamed = attributes.map((x: Json) =>
        x.name === "name" ? { ...x, name: "label" } : x,
      );
      await sql("update karta.layers set attributes = $2 where id = $1", [
        layer.id,
        JSON.stringify(renamed),
      ]);
      expect(code(await start(id, fingerprint))).toBe("409 preview_changed");
      const now = await preview(id);
      expect(now).toMatchObject({ field: "label", counts: { matched: 2 } });
      expect(now.fingerprint).not.toBe(fingerprint);
    });

    it("when the features get their ids from another column", async () => {
      const { id, fingerprint } = await seen();
      const table = `karta_data.${layer.table}`;
      await sql(`alter table ${table} add column code integer`);
      await sql(`update ${table} set code = 3 - karta_fid`);
      await sql(`alter table ${table} alter column code set not null`);
      await sql(`create unique index on ${table} (code)`);
      await sql(
        `update karta.layers set feature_id_column = 'code',
           attributes = attributes || '[{"name":"code","type":"integer"}]'::jsonb where id = $1`,
        [layer.id],
      );
      expect(code(await start(id, fingerprint))).toBe("409 preview_changed");
      const now = await preview(id, "?field=name");
      expect(now.examples.map((x: Json) => `${x.path} ${x.featureId}`)).toEqual([
        "A.jpg 2",
        "B.jpg 1",
      ]);
      expect(code(await start(id, now.fingerprint))).toBe("ok");
      const [row] = await sql("select id_column from karta.attachment_imports where id = $1", [id]);
      expect(row.id_column).toBe("code");
    });

    it("when the data was replaced", async () => {
      const { id, fingerprint } = await seen();
      await replaceData(layer);
      expect(code(await start(id, fingerprint))).toBe("409 data_replaced");
      expect(code(await send(at(layer, `/${id}/preview`)))).toBe("409 data_replaced");
      expect(code(await send(at(layer, `/${id}/files`)))).toBe("409 data_replaced");
      expect(code(await post(at(layer, `/${id}/stop`)))).toBe("ok");
    });

    it("and another choice than the preview's isn't started", async () => {
      const { id, fingerprint } = await seen();
      const other = { ...BY_NAME, way: "field_has_name" };
      expect(code(await start(id, fingerprint, layer, other))).toBe("409 preview_changed");
      const gone = { ...BY_NAME, field: "nope" };
      expect(code(await start(id, fingerprint, layer, gone))).toBe("409 preview_changed");
      const byRegion = { field: "region", way: "name_has_value" };
      const none = await preview(id, "?field=region&way=name_has_value");
      expect(none.counts.matched).toBe(0);
      expect(code(await start(id, none.fingerprint, layer, byRegion))).toBe("409 nothing_matched");
    });
  });

  it("adds nothing the second time, also to a full feature", async () => {
    const zip: File[] = ["A_1.jpg", "A_2.jpg", "A_3.jpg", "B.jpg"];
    await work(await started(zip));
    const again = await ready(zip);
    const shown = await preview(again);
    // Still the field it was the first time.
    expect(shown).toMatchObject({
      field: "name",
      counts: { matched: 0, existing: 4, overLimit: 0 },
    });
    expect(code(await start(again, shown.fingerprint))).toBe("409 nothing_matched");
    expect(await photos()).toHaveLength(4);
    await post(at(layer, `/${again}/stop`));

    const more = await started([...zip, "B_2.jpg"]);
    expect((await importOf(more)).counts).toMatchObject({ toAdd: 1, skipped: 4, waiting: 1 });
  });

  it("suggests the folders for photos numbered in a folder for each tree", async () => {
    const table = `karta_data.${layer.table}`;
    await sql(`update ${table} set name = karta_fid`);
    await sql(`insert into ${table} (name) values ('3'), ('17'), ('18')`);
    const id = await ready(["photos/17/1.jpg", "photos/18/3.jpg", "photos/18/x.jpg"]);
    const shown = await preview(id);
    expect(shown).toMatchObject({
      field: "name",
      way: "folder_has_value",
      counts: { matched: 3, features: 2, several: 0 },
      // By name only the one whose name says nothing, to the same tree.
      others: [],
    });
    const byName = await preview(id, "?field=name&way=name_has_value");
    expect(byName.counts).toMatchObject({ matched: 1, several: 2 });
    expect(byName.others).toEqual([{ way: "folder_has_value", matched: 3 }]);
    const { problems } = await problemsOf(id, "?field=name&way=name_has_value&status=several");
    expect(problems).toEqual(["The name and the folder belong to different features."]);
    // Seen by one way, it can't be started by the other.
    expect(code(await start(id, shown.fingerprint))).toBe("409 preview_changed");
    const byFolder = { field: "name", way: "folder_has_value" };
    expect(code(await start(id, shown.fingerprint, layer, byFolder))).toBe("ok");
    await work(id);
    expect(await photos()).toEqual(["4 photos/17/1.jpg", "5 photos/18/3.jpg", "5 photos/18/x.jpg"]);
    expect((await importOf(id)).way).toBe("folder_has_value");
  });

  it("doubts numbers in folders that say no feature", async () => {
    const table = `karta_data.${layer.table}`;
    await sql(`update ${table} set name = karta_fid`);
    await sql(`insert into ${table} (name) values ('3'), ('4'), ('12'), ('13'), ('2024')`);
    const doubt = async (paths: File[], query = "?field=name&way=name_has_value") => {
      const id = await ready(paths);
      const shown = await preview(id, query);
      await post(at(layer, `/${id}/stop`));
      return [shown.counts.matched, shown.numbered];
    };
    const other: File[] = ["101/1.jpg", "101/2.jpg", "102/1.jpg", "103/1.jpg"];
    const raised = { files: 4, example: { path: "101/1.jpg", value: "1" } };
    // The way isn't chosen: it is the only one that finds anything.
    expect(await doubt(other, "?field=name")).toEqual([4, raised]);
    expect(await doubt(other, "?field=name&way=folder_has_value")).toEqual([0, null]);
    expect(await doubt(["north/12.jpg", "south/13.jpg"])).toEqual([
      2,
      { files: 2, example: { path: "north/12.jpg", value: "12" } },
    ]);
    // Folders inside others, and a name without its counter.
    expect((await doubt(["x/a/1_2.jpg", "x/b/2.jpg"]))[1]).toMatchObject({ files: 2 });

    // One folder that holds them all, or none.
    expect(await doubt(["photos/1.jpg", "photos/2.jpg"])).toEqual([2, null]);
    expect(await doubt(["1.jpg", "2.jpg", "x/3.jpg"])).toEqual([3, null]);
    // The folder says the same feature, or the name is no short number.
    expect(await doubt(["1/1.jpg", "2/2.jpg"])).toEqual([2, null]);
    expect(await doubt(["x/2024.jpg", "y/2024_1.jpg"])).toEqual([2, null]);
    // Files that would not be added don't count.
    expect(await doubt(["x/1.jpg", "y/99.jpg"])).toEqual([1, null]);
  });

  it("offers no other way for a zip that has both files and folders with names", async () => {
    const id = await ready(["A.jpg", "B/IMG_a.jpg"]);
    expect(await preview(id)).toMatchObject({
      way: "name_has_value",
      counts: { matched: 2 },
      // By folder only the second, to the same feature: no choice.
      others: [],
    });
  });

  /** The sentences of a list, each once. */
  const problemsOf = async (id: string, query: string) => {
    const { body } = await send(at(layer, `/${id}/files${query}`));
    return { problems: [...new Set(body.files.map((x: Json) => x.problem))] };
  };

  it("the report keeps the preview's groups, and tells them from what the worker found", async () => {
    await work(await started(["A.jpg"]));
    await sql(`insert into karta_data.${layer.table} (name) values ('C'), ('C'), ('D')`);
    const zip: File[] = [
      "A.jpg",
      "B.jpg",
      ["B_1.jpg", "B.jpg"],
      "B_2.jpg",
      "C.jpg",
      ...["D_1.jpg", "D_2.jpg", "D_3.jpg", "D_4.jpg"],
      "Z.jpg",
    ];
    const id = await ready(zip);
    const list = async (query = "") => {
      const { body } = await send(at(layer, `/${id}/files${query}`));
      expectDocumented("listAttachmentImportFiles", 200, body);
      return Object.fromEntries(body.files.map((x: Json) => [x.path, x.outcome]));
    };
    const before = await list("?field=name&way=name_has_value");
    expect(before).toEqual({
      "A.jpg": "existing",
      "B.jpg": "matched",
      "B_1.jpg": "repeated",
      "B_2.jpg": "matched",
      "C.jpg": "several",
      "D_1.jpg": "over_limit",
      "D_2.jpg": "over_limit",
      "D_3.jpg": "over_limit",
      "D_4.jpg": "over_limit",
      "Z.jpg": "unmatched",
    });
    const { fingerprint } = await preview(id, "?field=name&way=name_has_value");
    expect(code(await start(id, fingerprint))).toBe("ok");
    expect(await list()).toEqual({ ...before, "B.jpg": "waiting", "B_2.jpg": "waiting" });
    expect(Object.keys(await list("?status=over_limit"))).toHaveLength(4);
    expect((await importOf(id)).counts).toEqual({
      files: 10,
      toAdd: 2,
      added: 0,
      skipped: 2,
      refused: 0,
      unmatched: 6,
      unusable: 0,
      waiting: 2,
    });
    // Someone added the same photo meanwhile: the worker finds it.
    await worker(
      `update karta.attachment_import_files set status = 'skipped', reason = 'existing', problem = 'x'
       where import_id = $1 and path = 'B_2.jpg'`,
      [id],
    );
    await work(id);
    expect(await list()).toEqual({ ...before, "B.jpg": "added", "B_2.jpg": "existing" });
    expect((await importOf(id)).counts).toMatchObject({ toAdd: 2, added: 1, skipped: 3 });
  });

  it("completes a zip sent in parts that storage has joined already", async () => {
    const { id, uploadId, key } = await begun();
    const parted = async () => {
      api.storage.multipart.set("mp-joined", key);
      await sql(
        "update karta.uploads set multipart_upload_id = 'mp-joined', part_size = 100 where id = $1",
        [uploadId],
      );
    };
    await parted();
    api.storage.completedSize = ZIP.size;
    const parts = [{ partNumber: 1, etag: "e1" }];
    const path = at(layer, `/${id}/complete`);
    try {
      // The parts are gone, and nobody has joined them.
      api.storage.multipart.delete("mp-joined");
      expect(code(await post(path, { parts }))).toBe("409 upload_incomplete");
      expect((await importOf(id)).status).toBe("uploading");
      await parted();
      const both = await Promise.all([post(path, { parts }), post(path, { parts })]);
      expect(both.map(code)).toEqual(["ok", "ok"]);
      expect((await importOf(id)).status).toBe("reading");
      await post(at(layer, `/${id}/stop`));
    } finally {
      api.storage.completedSize = undefined;
    }

    // The server went away after the join: only storage knows of it.
    const next = await begun();
    api.storage.objects.set(next.key, ZIP.size);
    await sql(
      "update karta.uploads set multipart_upload_id = 'mp-gone', part_size = 100 where id = $1",
      [next.uploadId],
    );
    const again = await post(at(layer, `/${next.id}/complete`), { parts });
    expect(again.body.import?.status, JSON.stringify(again.body)).toBe("reading");
  });

  describe("undo", () => {
    it("takes away what this import added, and nothing else", async () => {
      await work(await started(["A.jpg"]));
      await byHand(9, "by hand");
      const id = await started(["A.jpg", "A_2.jpg", "B.jpg"]);
      expect(code(await post(at(layer, `/${id}/undo`)))).toBe("409 import_active");
      await work(id);
      expect(await photos()).toHaveLength(4);
      // Also while they are turned off.
      await sql("update karta.layers set attachments_enabled = false where id = $1", [layer.id]);
      const undone = await post(at(layer, `/${id}/undo`), {}, mel);
      expectDocumented("undoAttachmentImport", 200, undone.body);
      expect(undone.body).toEqual({ removed: 2 });
      expect(await photos()).toEqual(["1 A.jpg", "1 by hand"]);
      expect(
        await sql("select distinct deleted_by from karta.attachments where import_id = $1", [id]),
      ).toEqual([{ deleted_by: mel.id }]);
      expect(await importOf(id)).toMatchObject({ status: "undone", canUndo: false });
      expect((await post(at(layer, `/${id}/undo`))).body).toEqual({ removed: 0 });
      // Each can come back.
      await sql("update karta.layers set attachments_enabled = true where id = $1", [layer.id]);
      const [{ id: one }] = await sql(
        "select id from karta.attachments where import_id = $1 and feature_id = '2'",
        [id],
      );
      expect(code(await post(`/layers/${layer.id}/attachments/${one}/restore`))).toBe("ok");
    });

    it("ends after 30 days", async () => {
      const id = await started(["A.jpg"]);
      await work(id);
      await sql(
        "update karta.attachment_imports set finished_at = now() - interval '31 days' where id = $1",
        [id],
      );
      expect(await importOf(id)).toMatchObject({ canUndo: false, undoUntil: null });
      expect(code(await post(at(layer, `/${id}/undo`)))).toBe("409 undo_expired");
      expect(await photos()).toHaveLength(1);
    });
  });

  describe("stop", () => {
    it("deletes one that has not started, with its zip, and frees the layer", async () => {
      const first = await begun();
      const second = await create();
      expect(code(second)).toBe("409 import_active");
      expect(JSON.stringify(second.body)).toContain(`"importId":"${first.id}"`);
      const gone = await post(at(layer, `/${first.id}/stop`));
      expectDocumented("stopAttachmentImport", 200, gone.body);
      expect(gone.body).toEqual({ import: null });
      expect((await post(at(layer, `/${first.id}/stop`))).body).toEqual({ import: null });
      expect(code(await send(at(layer, `/${first.id}`)))).toBe("404 import_not_found");

      const id = await ready(["A.jpg"]);
      const key = await zipKey(id);
      expect(api.storage.objects.has(key)).toBe(true);
      await post(at(layer, `/${id}/stop`));
      expect(api.storage.objects.has(key)).toBe(false);
      expect(code(await create())).toBe("ok");
    });

    it("stops one that is adding, and keeps what was added", async () => {
      const id = await started(["A.jpg", "B.jpg"]);
      const stopped = await post(at(layer, `/${id}/stop`));
      expectDocumented("stopAttachmentImport", 200, stopped.body);
      expect(stopped.body.import).toMatchObject({ status: "stopped", counts: { waiting: 2 } });
      expect(await jobOf(id, "attachment_import")).toMatchObject({ status: "cancelled" });
      expect((await post(at(layer, `/${id}/stop`))).body.import.status).toBe("stopped");
      expect(code(await create())).toBe("ok");
    });
  });

  const jobOf = async (id: string, type: string) =>
    (
      await sql(
        "select id, status::text from karta.jobs where payload->>'import_id' = $1 and type = $2",
        [id, type],
      )
    )[0];

  describe("who may", () => {
    it("only who manages the layer", async () => {
      expect(code(await create(layer, ned))).toBe("403 manage_required");
      expect(code(await create(layer, oto))).toBe("404 layer_not_found");
      expect(code(await create(layer, ada))).toBe("ok");
      const [{ id }] = (await send(at(layer))).body.imports;
      expect(code(await send(at(layer, `/${id}`), { as: ned }))).toBe("403 manage_required");
      expect(code(await send(at(layer, `/${id}/preview`), { as: oto }))).toBe(
        "404 layer_not_found",
      );
      // Through another layer of one's own it is not there.
      const other = await newLayer();
      for (const step of ["", "/preview", "/files"]) {
        expect(code(await send(at(other, `/${id}${step}`)))).toBe("404 import_not_found");
      }
      expect(code(await post(at(other, `/${id}/undo`)))).toBe("404 import_not_found");
      expect((await post(at(other, `/${id}/stop`))).body).toEqual({ import: null });
      expect((await importOf(id)).status).toBe("uploading");
      expect(code(await send(at(layer, "/nonsense")))).toBe("404 import_not_found");
    });

    it("not a manager who may edit some rows only, at whichever step", async () => {
      const manage = await addTeam(testDb, "Manage");
      const west = await addTeam(testDb, "West");
      const wes = await addPerson(testDb, "Wes", "publisher", [manage, west]);
      const l = layer;
      await givePermission(testDb, west.id, l.id, ["read", "write"], WEST);
      await givePermission(testDb, manage.id, l.id, ["read", "manage"]);
      expect(code(await create(l, wes))).toBe("403 whole_layer_required");
      const id = await ready(["A.jpg", "B.jpg"]);
      const { fingerprint } = await preview(id, "?field=name&way=name_has_value");
      const body = { ...BY_NAME, fingerprint };
      expect(code(await post(at(l, `/${id}/start`), body, wes))).toBe("403 whole_layer_required");
      expect(code(await post(at(l, `/${id}/complete`), {}, wes))).toBe("403 whole_layer_required");
      expect(code(await start(id, fingerprint))).toBe("ok");
      await work(id);
      expect(code(await post(at(l, `/${id}/undo`), {}, wes))).toBe("403 whole_layer_required");
      expect(await photos()).toHaveLength(2);
    });

    it("an API key only with the right to change, and its person's rights", async () => {
      const key = async (as: CurrentUser, access: "read" | "write") =>
        (
          await api.apiKeys.createPersonalKey(
            { name: "Key", access, expiresAt: new Date(Date.now() + 86_400_000) },
            as.id,
          )
        ).secret;
      const body = { data: await tokenOf(), ...ZIP };
      const ask = (secret: string) => send(at(layer), { method: "POST", key: secret, body });
      const read = await key(eve, "read");
      expect((await ask(read)).status).toBe(403);
      expect((await ask(await key(ned, "write"))).status).toBe(403);
      expect(code(await send(at(layer), { key: read }))).toBe("ok");
      expect(code(await ask(await key(eve, "write")))).toBe("ok");
    });
  });

  describe("the zip", () => {
    it("is never reached as an upload of data", async () => {
      const { id, uploadId } = await begun();
      const path = `/uploads/${uploadId}`;
      for (const as of [eve, ada]) {
        expect(code(await send(path, { as }))).toBe("404 upload_not_found");
        expect(code(await send(path, { as, method: "DELETE" }))).toBe("404 upload_not_found");
        expect(code(await post(`${path}/complete`, {}, as))).toBe("409 upload_for_photos");
      }
      const parts = { partNumbers: [1] };
      for (const as of [ned, oto]) {
        for (const [step, body] of [
          ["complete", {}],
          ["parts", parts],
          ["abort", {}],
        ] as const) {
          const res = await post(`${path}/${step}`, body, as);
          expect(res.status, `${as.name} ${step}`).toBeGreaterThanOrEqual(403);
          expect(res.status, `${as.name} ${step}`).toBeLessThan(409);
        }
      }
      const listed = await send("/uploads", { as: ada });
      expect(JSON.stringify(listed.body)).not.toContain(uploadId);
      expect((await importOf(id)).status).toBe("uploading");
      // Another who manages the layer can give it up, which ends the import.
      expect(code(await post(`${path}/abort`, {}, mel))).toBe("ok");
      expect(code(await send(at(layer, `/${id}`)))).toBe("404 import_not_found");
    });

    it("is not counted among the files", async () => {
      const before = (await send("/stats", { as: ada })).body;
      await ready(["A.jpg"]);
      const { jobs: _, ...now } = (await send("/stats", { as: ada })).body;
      const { jobs: __, ...then } = before;
      expect(now).toEqual(then);
    });

    it("is a .zip within the limits, for the data the page shows", async () => {
      const data = await tokenOf();
      const refused = async (change: object) =>
        code(await post(at(layer), { data, ...ZIP, ...change }));
      expect(await refused({ filename: "trees.gpkg" })).toBe("415 unsupported_format");
      expect(await refused({ size: 0 })).toBe("400 empty_file");
      expect(await refused({ size: 2 * 1024 ** 3 })).toBe("413 file_too_large");
      expect(await refused({ data: "0123456789abcdef" })).toBe("409 data_replaced");
      await sql("update karta.layers set attachments_enabled = false where id = $1", [layer.id]);
      expect(await refused({})).toBe("409 attachments_off");
    });
  });

  describe("around it", () => {
    it("the layer keeps its data and its photos while photos are added", async () => {
      const [{ id: upload }] = await sql(
        `insert into karta.uploads (storage_key, filename, content_type, size, status, team_id, uploaded_by)
         values ('uploads/new.geojson', 'new.geojson', 'application/json', 10, 'pending', $1, $2) returning id`,
        [managers.id, eve.id],
      );
      api.storage.objects.set("uploads/new.geojson", 10);
      const patch = (body: object) => send(`/layers/${layer.id}`, { method: "PATCH", body });
      const id = await started(["A.jpg"]);
      const replace = { replaceLayerId: layer.id, dropAttachments: true };
      expect(code(await post(`/uploads/${upload}/complete`, replace))).toBe("409 import_active");
      expect(code(await patch({ attachments: { enabled: false } }))).toBe("409 import_active");
      await work(id);
      expect(code(await patch({ attachments: { enabled: false } }))).toBe("ok");
    });

    it("a job that is lost, or can't be started, frees the layer", async () => {
      const reading = await begun();
      api.storage.objects.set(reading.key, ZIP.size);
      api.queue.failWith = new Error("Hatchet is away");
      try {
        await post(at(layer, `/${reading.id}/complete`));
      } finally {
        api.queue.failWith = undefined;
      }
      expect(await importOf(reading.id)).toMatchObject({
        status: "failed",
        error: expect.stringContaining("Send it again"),
        finishedAt: expect.any(String),
      });

      const id = await started(["A.jpg"]);
      const { id: job } = await jobOf(id, "attachment_import");
      const [{ hatchet_run_id: run }] = await sql(
        `update karta.jobs set status = 'running', created_at = now() - interval '2 days',
           updated_at = now() - interval '2 days' where id = $1 returning hatchet_run_id`,
        [job],
      );
      api.queue.states.set(run, "ended" as never);
      await api.jobs.failLost({ olderThanMs: 1000 });
      expect((await importOf(id)).status).toBe("failed");
      expect(code(await post(`/jobs/${job}/retry`))).toMatch(/^409 /);
      expect(code(await create())).toBe("ok");
    });

    it("a job that waits for its next attempt, or for another import, is not taken for lost", async () => {
      const id = await started(["A.jpg", "B.jpg"]);
      const { id: job } = await jobOf(id, "attachment_import");
      // Its attempt ended after hours; Hatchet has the run in its queue again.
      const [{ hatchet_run_id: run }] = await sql(
        `update karta.jobs set status = 'running', attempts = 1, progress = 0.5,
           updated_at = now() - interval '9 hours' where id = $1 returning hatchet_run_id`,
        [job],
      );
      api.queue.states.set(run, "active");
      expect(await api.jobs.failLost({ olderThanMs: 15 * 60_000 })).toBe(0);
      expect(api.queue.asked).toContain(run);
      expect((await importOf(id)).status).toBe("importing");
      // The next attempt has written: whatever is heard of the run then is old.
      api.queue.states.set(run, "ended");
      api.queue.whileAsked = async () => {
        await sql("update karta.jobs set attempts = 2, updated_at = now() where id = $1", [job]);
      };
      expect(await api.jobs.failLost({ olderThanMs: 15 * 60_000 })).toBe(0);
      api.queue.whileAsked = undefined;
      expect((await importOf(id)).status).toBe("importing");
      expect((await jobOf(id, "attachment_import")).status).toBe("running");
    });

    it("cancelling its job waits for the worker's locks, and never locks the job first", async () => {
      const id = await started(["A.jpg"]);
      const { id: job } = await jobOf(id, "attachment_import");
      const client = new pg.Client({ connectionString: testDb.urlFor("karta_worker") });
      await client.connect();
      try {
        // As the worker holds them: the layer, the import, then the job.
        await client.query("begin");
        await client.query("select 1 from karta.layers where id = $1 for no key update", [
          layer.id,
        ]);
        const cancelled = post(`/jobs/${job}/cancel`);
        await expect
          .poll(
            async () =>
              (
                await sql(
                  "select count(*)::integer as n from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'",
                )
              )[0].n,
          )
          .toBeGreaterThan(0);
        await client.query(
          "select 1 from karta.attachment_imports where id = $1 for no key update nowait",
          [id],
        );
        await client.query("select 1 from karta.jobs where id = $1 for share nowait", [job]);
        await client.query("commit");
        expect(code(await cancelled)).toBe("ok");
      } finally {
        await client.end();
      }
      expect((await importOf(id)).status).toBe("stopped");
    });

    it("cancelling the reading says that it was cancelled", async () => {
      const { id, key } = await begun();
      api.storage.objects.set(key, ZIP.size);
      await post(at(layer, `/${id}/complete`));
      const { id: job } = await jobOf(id, "attachment_import_read");
      expect(code(await post(`/jobs/${job}/cancel`))).toBe("ok");
      expect(await importOf(id)).toMatchObject({
        status: "failed",
        error: "Reading the zip was cancelled. Send it again to go on.",
      });
    });

    it("a zip that never came is given up as any upload, and frees the layer", async () => {
      const { id, uploadId, key } = await begun();
      await sql("update karta.uploads set updated_at = now() - interval '8 days' where id = $1", [
        uploadId,
      ]);
      expect(await api.uploads.abortAbandoned({ olderThanMs: 7 * 86_400_000 })).toBe(1);
      expect(code(await send(at(layer, `/${id}`)))).toBe("404 import_not_found");
      // The file came after that, through an address that still worked.
      api.storage.objects.set(key, ZIP.size);
      await sql("update karta.uploads set updated_at = now() - interval '30 hours' where id = $1", [
        uploadId,
      ]);
      await api.uploads.deleteLateFiles();
      expect(api.storage.objects.has(key)).toBe(false);
    });

    it("cancelling its job stops it", async () => {
      const id = await started(["A.jpg"]);
      const { id: job } = await jobOf(id, "attachment_import");
      expect(code(await post(`/jobs/${job}/cancel`))).toBe("ok");
      expect((await importOf(id)).status).toBe("stopped");
    });

    it("a zip that was read is news to who sent it only, and no line on the jobs page", async () => {
      const id = await ready(["A.jpg"]);
      const { id: job } = await jobOf(id, "attachment_import_read");
      const lists = async (as: CurrentUser, query: string) =>
        (await send(`/jobs?${query}`, { as })).body.jobs.some((j: Json) => j.id === job);
      expect(await lists(eve, "routine=false")).toBe(true);
      expect(await lists(mel, "routine=false")).toBe(false);
      expect(await lists(ada, "routine=false")).toBe(false);
      expect(await lists(eve, "limit=50")).toBe(false);
      expect(await lists(ada, "limit=50&maintenance=true")).toBe(true);
    });

    it("deleting the layer ends it, and its zip goes", async () => {
      const id = await started(["A.jpg"]);
      const key = await zipKey(id);
      expect((await send(`/layers/${layer.id}`, { method: "DELETE" })).status).toBeLessThan(300);
      expect(api.storage.objects.has(key)).toBe(false);
      expect((await jobOf(id, "attachment_import")).status).toBe("cancelled");
    });

    it("webhooks hear of it once, when it ends, and once when it is undone", async () => {
      await sql(
        `insert into karta.webhooks (name, url, secret_ciphertext, events, layer_ids)
         values ('Hook', 'https://hooks.example/', '', '{layer.updated}', $1)`,
        [[layer.id]],
      );
      const told = async () => {
        const rows = await sql("delete from karta.webhook_deliveries returning *");
        rows.forEach(expectWebhookBody);
        return rows.map((r) => r.event);
      };
      const id = await started(["A.jpg", "B.jpg"]);
      expect(await told()).toEqual([]);
      await work(id);
      expect(await told()).toEqual(["layer.updated"]);
      await post(at(layer, `/${id}/undo`));
      expect(await told()).toEqual(["layer.updated"]);
      // One that added nothing is no news.
      const empty = await started(["A.jpg"]);
      await post(at(layer, `/${empty}/stop`));
      expect(await told()).toEqual([]);
      await sql("delete from karta.webhooks");
    });

    it("the worker has the rights it needs, and doesn't start imports", async () => {
      const { id, uploadId } = await begun();
      await expect(
        worker(
          "insert into karta.attachment_imports (layer_id, source_table, id_column, filename) values ($1, 't', 'id', 'x')",
          [layer.id],
        ),
      ).rejects.toThrow("permission denied");
      await importFile(testDb, id, 0, "a.jpg");
      await worker("delete from karta.attachment_import_files where import_id = $1", [id]);
      await worker("delete from karta.uploads where id = $1 and for_attachments", [uploadId]);
      await worker("delete from karta.attachment_imports where id = $1", [id]);
    });
  });
});
