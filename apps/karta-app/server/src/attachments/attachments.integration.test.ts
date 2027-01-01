/**
 * Photos and PDFs on features (D-186, D-187) through /api and /pub, over
 * PostgreSQL: who may add and see what, and above all that one never shows on
 * another feature, whatever is replaced, restored or still served meanwhile.
 * The worker is played by SQL.
 */
import type { RowRule } from "@karta/job-types/row-rule";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { CurrentUser } from "../auth/guard.js";
import { createDb, type Db } from "../db/client.js";
import { setupDatabase } from "../db/setup.js";
import { storageUse } from "../stats/storage.js";
import { addUploadLayer, givePermission, TEST_APP_URL, testApi } from "../testing/api.js";
import { expectDocumented } from "../testing/openapi.js";
import { addPerson, addTeam, type TestTeam } from "../testing/people.js";
import { adminUrl, createTestDatabase, type TestDatabase } from "../testing/pg.js";
import { expectWebhookBody } from "../testing/webhooks.js";

const WEST: RowRule = { attr: "region", op: "eq", value: "West" };
const PHOTO = { filename: "home garden.jpg", size: 100, contentType: "image/jpeg" };

// biome-ignore lint/suspicious/noExplicitAny: response bodies are checked field by field.
type Json = any;
type Layer = { id: string; table: string; slug: string };

describe.skipIf(!adminUrl)("attachments (integration)", () => {
  let testDb: TestDatabase;
  let db: Db;
  let api: ReturnType<typeof testApi>;
  let editors: TestTeam;
  let readers: TestTeam;
  let west: TestTeam;
  /** An admin; an editor of all rows; an editor of the West's; a reader. */
  let ada: CurrentUser;
  let eve: CurrentUser;
  let wes: CurrentUser;
  let ria: CurrentUser;
  let layer: Layer;

  const sql = async (text: string, params?: unknown[]): Promise<Json[]> =>
    (await testDb.query("superuser", text, params)).rows;

  interface Init {
    method?: string;
    as?: CurrentUser;
    body?: unknown;
    headers?: Record<string, string>;
  }
  async function send(path: string, init: Init = {}): Promise<{ status: number; body: Json }> {
    const headers = new Headers({ origin: TEST_APP_URL, ...init.headers });
    headers.set("x-test-user", (init.as ?? eve).id);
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
  const code = ({ status, body }: { status: number; body: Json }) => `${status} ${body?.error}`;

  async function newLayer(on = true): Promise<Layer> {
    const { id, table } = await addUploadLayer(testDb);
    const [row] = await sql(
      "update karta.layers set attachments_enabled = $2 where id = $1 returning slug",
      [id, on],
    );
    await givePermission(testDb, editors.id, id, ["read", "write", "manage"]);
    await givePermission(testDb, readers.id, id, ["read"]);
    await givePermission(testDb, west.id, id, ["read", "write"], WEST);
    return { id, table, slug: row.slug };
  }

  const tokenOf = async (l = layer): Promise<string> =>
    (await send(`/layers/${l.id}/items/1`, { as: ada })).body.data;

  /** What the worker does with a photo: also a key of its own for the original. */
  const process = (id: string) =>
    sql(
      `update karta.attachments set status = 'ready', kind = 'image', width = 4000, height = 3000,
         original_key = original_key || '-job-1.jpg', large_key = original_key || '-l',
         small_key = original_key || '-s', versions_size = 20
       where id = $1`,
      [id],
    );

  /** Adds a photo as a person does, and has it processed. */
  async function add(fid = "1", l = layer, file: Partial<typeof PHOTO> = {}): Promise<string> {
    const made = await post(`/layers/${l.id}/items/${fid}/attachments`, {
      data: await tokenOf(l),
      ...PHOTO,
      ...file,
    });
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    const { id } = made.body.attachment;
    api.storage.objects.set(`attachments/${l.id}/${id}/original`, 100);
    const done = await post(`/layers/${l.id}/attachments/${id}/complete`);
    expect(done.body.attachment.status).toBe("processing");
    if (file.contentType === "application/pdf") {
      await sql("update karta.attachments set status = 'ready', kind = 'pdf' where id = $1", [id]);
    } else await process(id);
    return id;
  }

  async function list(as: CurrentUser, fid = "1", l = layer, query = ""): Promise<Json> {
    const res = await send(
      `/layers/${l.id}/items/${fid}/attachments?data=${await tokenOf(l)}${query}`,
      { as },
    );
    return res.status === 200 ? res.body.attachments : code(res);
  }
  const ids = (found: Json) => (Array.isArray(found) ? found.map((a: Json) => a.id) : found);

  /** What a tile's popup asks for: with a person's token, a key, or nothing. */
  async function pub(path: string, who?: CurrentUser | string): Promise<Json> {
    let credential = typeof who === "string" ? who : undefined;
    if (who && typeof who !== "string") {
      const claims = { sub: who.id, teams: who.teams.map((t) => t.id), admin: who.isAdmin };
      credential = (await api.tokens.issue(claims)).token;
    }
    const res = await api.app.request(`/pub${path}`, {
      headers: credential ? { authorization: `Bearer ${credential}` } : {},
    });
    const body: Json = await res.json();
    if (res.status !== 200) return `${res.status} ${body.error}`;
    if (!path.includes("style.json")) expect(res.headers.get("cache-control")).toBe("no-store");
    return body.attachments ?? body;
  }
  const asked = (l: Layer, fid: string, data: string) =>
    `/layers/${l.slug}/items/${fid}/attachments?data=${data}`;
  /** What the layer's own style tells a caller of its attachments. */
  const hint = async (l: Layer, who?: CurrentUser) =>
    (await pub(`/layers/${l.slug}/style.json?basemap=none`, who)).metadata["karta:layers"][0]
      .attachments;

  /** The worker's swap to a new table with the same numbers. */
  async function replaceData(l: Layer, retiredAgo = "1 hour"): Promise<void> {
    const next = `${l.table}_n`;
    await testDb.query(
      "karta_worker",
      `create table karta_data.${next} (like karta_data.${l.table} including all);
       insert into karta_data.${next} overriding system value select * from karta_data.${l.table};
       grant select, insert, update, delete on karta_data.${next} to karta_app;`,
    );
    await sql("update karta.layers set source_table = $2, revision = revision + 1 where id = $1", [
      l.id,
      next,
    ]);
    await sql(
      `insert into karta.retired_tables (schema_name, table_name, layer_id, retired_at)
       values ('karta_data', $1, $2, now() - $3::interval)`,
      [l.table, l.id, retiredAgo],
    );
    l.table = next;
  }

  async function publish(l: Layer, table: string | null): Promise<void> {
    await sql(
      `with b as (insert into karta.builds (id, layer_id, format, storage_key, size, min_zoom, max_zoom, source_table)
         values (gen_random_uuid(), $1, 'pmtiles', gen_random_uuid()::text, 5, 0, 14, $2) returning id)
       update karta.layers set mode = 'published', current_build_id = (select id from b) where id = $1`,
      [l.id, table],
    );
  }

  async function newMap(l: Layer, visibility: string, filter: unknown = null) {
    const slug = `map-${Math.random().toString(36).slice(2)}`;
    const [{ id }] = await sql(
      "insert into karta.maps (slug, title, visibility, opened_layer_ids) values ($1, 'Map', $2::karta.visibility, $3) returning id",
      [slug, visibility, [l.id]],
    );
    await sql(
      "insert into karta.map_layers (map_id, layer_id, position, filter) values ($1, $2, 0, $3)",
      [id, l.id, filter === null ? null : JSON.stringify(filter)],
    );
    const { secret } = await api.apiKeys.createMapKey(id, { name: "Site" }, ada.id);
    return { id, slug, secret };
  }
  const through = (map: { slug: string }, l: Layer, fid: string, data: string) =>
    `/maps/${map.slug}/layers/${l.slug}/items/${fid}/attachments?data=${data}`;

  beforeAll(async () => {
    testDb = await createTestDatabase();
    await setupDatabase({
      migrationDatabaseUrl: testDb.urlFor("karta_owner"),
      dataSchema: "karta_data",
    });
    editors = await addTeam(testDb, "Editors");
    readers = await addTeam(testDb, "Readers");
    west = await addTeam(testDb, "West");
    ada = await addPerson(testDb, "Ada", "admin");
    eve = await addPerson(testDb, "Eve", "publisher", [editors]);
    wes = await addPerson(testDb, "Wes", "editor", [west]);
    ria = await addPerson(testDb, "Ria", "viewer", [readers]);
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

  describe("adding", () => {
    it("tells its limits, also to an editor", async () => {
      const limits = await send("/attachments/settings", { as: wes });
      expect(limits).toMatchObject({
        status: 200,
        body: { maxBytes: 20 * 1024 ** 2, perFeature: 3, importMaxFiles: 10_000 },
      });
      expectDocumented("getAttachmentSettings", 200, limits.body);
    });

    it("signs one address, starts one job, and shows it once it is ready", async () => {
      const path = `/layers/${layer.id}/items/1/attachments`;
      const made = await post(path, { data: await tokenOf(), ...PHOTO, caption: "  Gate " });
      expectDocumented("createAttachment", 201, made.body);
      const { attachment, upload } = made.body;
      expect(attachment).toMatchObject({
        status: "pending",
        kind: null,
        caption: "Gate",
        filename: "home garden.jpg",
        createdBy: { id: eve.id, name: "Eve" },
        small: null,
      });
      expect(upload.headers).toEqual({ "Content-Type": "image/jpeg" });
      expect(upload.url).toContain(`attachments/${layer.id}/${attachment.id}/original`);
      expect(upload.url).not.toContain("garden");
      // The address takes a file of the announced size only (D-196).
      expect(api.storage.presigned.at(-1)).toMatchObject({ kind: "put", options: { size: 100 } });

      const complete = `/layers/${layer.id}/attachments/${attachment.id}/complete`;
      expect(code(await post(complete))).toBe("409 upload_incomplete");
      api.storage.objects.set(`attachments/${layer.id}/${attachment.id}/original`, 100);
      const before = api.queue.enqueued.length;
      const done = await post(complete);
      expectDocumented("completeAttachment", 200, done.body);
      expect((await post(complete)).body.attachment.status).toBe("processing");
      expect(api.queue.enqueued.slice(before)).toMatchObject([
        { task: "attachment_process", input: { attachment_id: attachment.id } },
      ]);

      expect(await list(ria)).toEqual([]);
      expect(ids(await list(eve))).toEqual([attachment.id]);
      await process(attachment.id);
      const [seen] = await list(ria);
      expectDocumented("listAttachments", 200, { attachments: [seen] });
      // A photo's name may say something, and who added it is for editors.
      expect(seen).toMatchObject({ caption: "Gate", filename: null, status: "ready", width: 4000 });
      expect(seen.large).toContain("-l?get");
      expect(seen).not.toHaveProperty("createdBy");
    });

    it("refuses other files, too large ones, and a file of another size", async () => {
      const path = `/layers/${layer.id}/items/1/attachments`;
      const data = await tokenOf();
      const refused = async (file: object) => code(await post(path, { data, ...PHOTO, ...file }));
      expect(await refused({ contentType: "image/heic" })).toBe("415 heic_not_supported");
      expect(await refused({ filename: "IMG_1.HEIC", contentType: "" })).toBe(
        "415 heic_not_supported",
      );
      expect(await refused({ contentType: "image/svg+xml" })).toBe("415 unsupported_format");
      expect(await refused({ size: 0 })).toBe("400 empty_file");
      expect(await refused({ size: 30 * 1024 ** 2 })).toBe("413 file_too_large");

      const { attachment } = (await post(path, { data, ...PHOTO })).body;
      const key = `attachments/${layer.id}/${attachment.id}/original`;
      api.storage.objects.set(key, 101);
      const complete = `/layers/${layer.id}/attachments/${attachment.id}/complete`;
      expect(code(await post(complete))).toBe("409 size_differs");
      expect(api.storage.objects.has(key)).toBe(false);
      expect(code(await post(complete))).toBe("404 attachment_not_found");
    });

    it("keeps to the number per feature, also when added at once or restored", async () => {
      const data = await tokenOf();
      const path = `/layers/${layer.id}/items/1/attachments`;
      const first = await add();
      const results = await Promise.all([1, 2, 3, 4].map(() => post(path, { data, ...PHOTO })));
      expect(results.map((r) => r.status).sort()).toEqual([201, 201, 409, 409]);
      expect(results.find((r) => r.status === 409)?.body).toMatchObject({
        error: "too_many_attachments",
        limit: 3,
      });
      await send(`/layers/${layer.id}/attachments/${first}`, { method: "DELETE" });
      expect((await post(path, { data, ...PHOTO })).status).toBe(201);
      expect(code(await post(`/layers/${layer.id}/attachments/${first}/restore`))).toBe(
        "409 too_many_attachments",
      );
      // Another feature has room of its own.
      await add("2");
    });

    it("counts none whose file never came, but takes one that comes late", async () => {
      const data = await tokenOf();
      const path = `/layers/${layer.id}/items/1/attachments`;
      const pending = async () => (await post(path, { data, ...PHOTO })).body.attachment.id;
      const all = [await pending(), await pending(), await pending()];
      const summary = async () =>
        (await send(`/layers/${layer.id}/attachments/summary`)).body.count;
      expect(code(await post(path, { data, ...PHOTO }))).toBe("409 too_many_attachments");
      expect(await summary()).toBe(3);
      await sql(
        "update karta.attachments set created_at = now() - interval '16 minutes' where layer_id = $1",
        [layer.id],
      );
      expect(await summary()).toBe(0);
      expect(await list(eve)).toEqual([]);
      const late = async (id: string) => {
        api.storage.objects.set(`attachments/${layer.id}/${id}/original`, 100);
        return post(`/layers/${layer.id}/attachments/${id}/complete`);
      };
      const [first, second] = [await add(), await add()];
      expect((await late(all[0])).status).toBe(200);
      expect(ids(await list(eve))).toEqual([first, second, all[0]]);
      expect(code(await late(all[1]))).toBe("409 too_many_attachments");
    });

    it("keeps a caption to one line, without control characters", async () => {
      const id = await add();
      const { body, status } = await send(`/layers/${layer.id}/attachments/${id}`, {
        method: "PATCH",
        body: { caption: " North\u0000 side\r\nin\u0007 May\n" },
      });
      expect(status).toBe(200);
      expect(body.attachment.caption).toBe("North side in May");
    });
  });

  describe("changing", () => {
    it("describes, orders, deletes and restores", async () => {
      const [one, two] = [await add(), await add("1", layer, { contentType: "application/pdf" })];
      const at = (id: string) => `/layers/${layer.id}/attachments/${id}`;
      const caption = await send(at(one), { method: "PATCH", body: { caption: "North" } });
      expectDocumented("updateAttachment", 200, caption.body);
      const order = (wanted: string[], data: string) =>
        send(`/layers/${layer.id}/items/1/attachments/order`, {
          method: "PUT",
          body: { data, ids: wanted },
        });
      const data = await tokenOf();
      expect(code(await order([two], data))).toBe("409 attachments_changed");
      expect(code(await order([two, two], data))).toBe("409 attachments_changed");
      expect(code(await order([two, one], "other"))).toBe("409 data_replaced");
      const ordered = await order([two, one], data);
      expectDocumented("orderAttachments", 200, ordered.body);
      const seen = await list(ria);
      expect(ids(seen)).toEqual([two, one]);
      // A PDF is a download with its name.
      expect(seen[0]).toMatchObject({ kind: "pdf", filename: "home garden.jpg", large: null });
      const signed = api.storage.presigned.findLast((p) => p.key.endsWith(`${two}/original`));
      expect(signed).toMatchObject({ options: { filename: "home garden.jpg" } });

      expect((await send(at(one), { method: "DELETE" })).status).toBe(204);
      expect(ids(await list(eve))).toEqual([two]);
      expect(code(await send(at(one), { method: "PATCH", body: { caption: null } }))).toBe(
        "404 attachment_not_found",
      );
      const all = await list(eve, "1", layer, "&deleted=true");
      expect(all.find((a: Json) => a.id === one)).toMatchObject({
        deletedBy: { name: "Eve" },
        deletedAt: expect.any(String),
      });
      expect(await list(ria, "1", layer, "&deleted=true")).toBe("403 write_required");
      const back = await post(`${at(one)}/restore`);
      expectDocumented("restoreAttachment", 200, back.body);
      expect(ids(await list(ria))).toEqual([two, one]);
    });

    it("deletes for good: the row, then the files it names", async () => {
      const keysOf = async (id: string): Promise<string[]> => {
        const [row] = await sql("select * from karta.attachments where id = $1", [id]);
        return [row.original_key, row.large_key, row.small_key];
      };
      const forGood = (id: string) =>
        send(`/layers/${layer.id}/attachments/${id}?forGood=true`, { method: "DELETE" });
      const id = await add();
      const keys = await keysOf(id);
      for (const key of keys) api.storage.objects.set(key, 9);
      expect((await forGood(id)).status).toBe(204);
      expect(keys.some((key) => api.storage.objects.has(key))).toBe(false);
      expect(await sql("select 1 from karta.attachments where id = $1", [id])).toEqual([]);
      const [entry] = await sql(
        "select title, details from karta.audit_events where entity_type = 'attachment' and entity_id = $1 and action = 'delete'",
        [id],
      );
      expect(entry).toMatchObject({ title: "home garden.jpg", details: { forGood: true } });

      // Also one that was deleted before. Storage is away: the clean-up finds the files.
      const second = await add();
      await send(`/layers/${layer.id}/attachments/${second}`, { method: "DELETE" });
      api.storage.beforeDelete = () => {
        throw new Error("storage is away");
      };
      expect((await forGood(second)).status).toBe(204);
      api.storage.beforeDelete = undefined;
      expect(code(await post(`/layers/${layer.id}/attachments/${second}/restore`))).toBe(
        "404 attachment_not_found",
      );
    });

    it("gives the original to editors only", async () => {
      const id = await add();
      const path = `/layers/${layer.id}/attachments/${id}/original`;
      expect(code(await send(path, { as: ria }))).toBe("403 write_required");
      const got = await send(path);
      expectDocumented("getAttachmentOriginal", 200, got.body);
      expect(api.storage.presigned.at(-1)).toMatchObject({
        key: `attachments/${layer.id}/${id}/original-job-1.jpg`,
        options: { filename: "home garden.jpg" },
      });
    });

    it("hides them when turned off, and keeps them", async () => {
      const id = await add();
      const data = await tokenOf();
      const turn = (enabled: boolean) =>
        send(`/layers/${layer.id}`, { method: "PATCH", body: { attachments: { enabled } } });
      const off = await turn(false);
      expect(off.body.layer.attachments).toEqual({ enabled: false, private: false });
      expect(off.body.layer).not.toHaveProperty("attachmentsEnabled");
      expect((await send(`/layers/${layer.id}/items/1`)).body).not.toHaveProperty("data");
      const path = `/layers/${layer.id}/items/1/attachments`;
      expect((await send(`${path}?data=${data}`)).body.attachments).toEqual([]);
      expect(await pub(asked(layer, "1", data), ria)).toEqual([]);
      expect(await hint(layer, ria)).toBeUndefined();
      expect(code(await post(path, { data, ...PHOTO }))).toBe("409 attachments_off");
      await turn(true);
      expect(ids(await list(ria))).toEqual([id]);
    });
  });

  describe("row rules", () => {
    it("lets someone see and change only those of their rows", async () => {
      const [mine, other] = [await add("1"), await add("2")];
      expect(ids(await list(wes, "1"))).toEqual([mine]);
      // As if the feature were gone.
      expect(await list(wes, "2")).toBe("404 item_not_found");
      const patch = (id: string) =>
        send(`/layers/${layer.id}/attachments/${id}`, {
          method: "PATCH",
          as: wes,
          body: { caption: "x" },
        });
      expect((await patch(mine)).status).toBe(200);
      expect(code(await patch(other))).toBe("404 attachment_not_found");
      const data = await tokenOf();
      expect(
        code(await post(`/layers/${layer.id}/items/2/attachments`, { data, ...PHOTO }, wes)),
      ).toBe("404 item_not_found");
      expect(ids(await pub(asked(layer, "1", data), wes))).toEqual([mine]);
      expect(await pub(asked(layer, "2", data), wes)).toEqual([]);
      // Published, a row rule gives nothing at all (rule 12).
      await publish(layer, layer.table);
      expect(await pub(asked(layer, "1", data), wes)).toBe("404 layer_not_found");
      expect(
        code(await send(`/layers/${layer.id}/items/1/attachments?data=${data}`, { as: wes })),
      ).toBe("404 layer_not_found");
    });

    it("tells apart what someone reads from what they may edit", async () => {
      const both = await addPerson(testDb, `Bo${Date.now()}`, "editor", [readers, west]);
      const id = await add("2");
      const [seen] = await list(both, "2");
      expect(seen).toMatchObject({ id, filename: null });
      expect(await list(both, "2", layer, "&deleted=true")).toBe("403 row_not_editable");
      const del = await send(`/layers/${layer.id}/attachments/${id}`, {
        method: "DELETE",
        as: both,
      });
      expect(code(del)).toBe("403 row_not_editable");
    });
  });

  describe("never on another feature", () => {
    it("has none after a replace with the same numbers, by the old token or the new", async () => {
      const id = await add();
      const old = await tokenOf();
      await replaceData(layer);
      const now = await tokenOf();
      expect(now).not.toBe(old);
      for (const data of [old, now]) {
        const res = await send(`/layers/${layer.id}/items/1/attachments?data=${data}&deleted=true`);
        expect(res.body).toEqual({ attachments: [] });
        expect(await pub(asked(layer, "1", data), ria)).toEqual([]);
      }
      const added = await post(`/layers/${layer.id}/items/1/attachments`, { data: old, ...PHOTO });
      expect(code(added)).toBe("409 data_replaced");
      for (const [method, path] of [
        ["POST", "/restore"],
        ["DELETE", ""],
        ["GET", "/original"],
      ] as const) {
        const res = await send(`/layers/${layer.id}/attachments/${id}${path}`, { method });
        expect(code(res)).toBe("404 attachment_not_found");
      }
    });

    it("has none on the tiles of a build made before the replace", async () => {
      await add();
      await publish(layer, layer.table);
      const old = await tokenOf();
      expect(await hint(layer, ria)).toEqual({ data: old, idAttribute: null });
      expect(await pub(asked(layer, "1", old), ria)).toHaveLength(1);
      // Swapped, and the old build is still served.
      await replaceData(layer);
      const fresh = await add();
      const served = await hint(layer, ria);
      expect(served.data).toBe(old);
      expect(await pub(asked(layer, "1", served.data), ria)).toEqual([]);
      await publish(layer, layer.table);
      const { data } = await hint(layer, ria);
      expect(ids(await pub(asked(layer, "1", data), ria))).toEqual([fresh]);
      // From before builds said which table they were made of.
      await publish(layer, null);
      expect(await hint(layer, ria)).toBeUndefined();
    });

    it("gives nothing just after a replace, while a replica may draw old tiles", async () => {
      await replaceData(layer, "100 seconds");
      const id = await add();
      const data = await tokenOf();
      expect(await pub(asked(layer, "1", data), ria)).toEqual([]);
      expect(ids(await list(ria))).toEqual([id]);
      await sql("update karta.retired_tables set retired_at = now() - interval '121 seconds'");
      expect(ids(await pub(asked(layer, "1", data), ria))).toEqual([id]);
    });

    it("gives nothing just after a build of other data was superseded", async () => {
      const supersede = async (table: string | null, ago: string) => {
        await sql("delete from karta.builds where layer_id = $1 and superseded_at is not null", [
          layer.id,
        ]);
        await sql(
          `insert into karta.builds (id, layer_id, format, storage_key, size, min_zoom, max_zoom, source_table, superseded_at)
           values (gen_random_uuid(), $1, 'pmtiles', gen_random_uuid()::text, 5, 0, 14, $2, now() - $3::interval)`,
          [layer.id, table, ago],
        );
      };
      const old = layer.table;
      await replaceData(layer);
      await publish(layer, layer.table);
      const id = await add();
      const seen = async () => ids(await pub(asked(layer, "1", await tokenOf()), ria));
      // The rebuild has just ended: a replica may still serve the old build.
      for (const table of [old, null]) {
        await supersede(table, "100 seconds");
        expect(await seen()).toEqual([]);
        await supersede(table, "121 seconds");
        expect(await seen()).toEqual([id]);
      }
      // An ordinary rebuild shows the same features.
      await supersede(layer.table, "1 second");
      expect(await seen()).toEqual([id]);
    });

    it("drops a file whose feature's data was replaced while it was sent", async () => {
      const data = await tokenOf();
      const made = await post(`/layers/${layer.id}/items/1/attachments`, { data, ...PHOTO });
      const { id } = made.body.attachment;
      api.storage.objects.set(`attachments/${layer.id}/${id}/original`, 100);
      const complete = `/layers/${layer.id}/attachments/${id}/complete`;
      const [job] = await sql(
        `insert into karta.jobs (type, status, payload, layer_id) values ('vector_ingest', 'running', '{}', $1) returning id`,
        [layer.id],
      );
      expect(code(await post(complete))).toBe("409 replace_active");
      await replaceData(layer);
      await sql("update karta.jobs set status = 'succeeded' where id = $1", [job.id]);
      expect(code(await post(complete))).toBe("404 attachment_not_found");
      expect(await list(eve)).toEqual([]);
    });

    it("says where a tile has the id, when it isn't the tile feature's own", async () => {
      await sql(`alter table karta_data.${layer.table} alter name set not null`);
      await sql("update karta.layers set feature_id_column = 'name' where id = $1", [layer.id]);
      const told = await hint(layer, ria);
      expect(told).toMatchObject({ idAttribute: "name" });
      const made = await post(`/layers/${layer.id}/items/A/attachments`, {
        data: told.data,
        ...PHOTO,
      });
      expect(made.status).toBe(201);
      await process(made.body.attachment.id);
      expect(ids(await pub(asked(layer, "A", told.data), ria))).toEqual([made.body.attachment.id]);
      expect(await pub(asked(layer, "1", told.data), ria)).toEqual([]);
      expect(await pub(asked(layer, "%00", told.data), ria)).toEqual([]);
    });
  });

  describe("with their feature", () => {
    const remove = async (fid: string) => {
      const { etag } = (await send(`/layers/${layer.id}/items/${fid}`)).body.item;
      const res = await send(`/layers/${layer.id}/items/${fid}`, {
        method: "DELETE",
        headers: { "if-match": `"${etag}"` },
      });
      expect(res.status).toBe(200);
    };
    const lastEdit = async () =>
      (await send(`/layers/${layer.id}/edits`)).body.edits[0].id as string;
    const undo = (edit: string, seen: Record<string, string> = { "if-none-match": "*" }) =>
      send(`/layers/${layer.id}/edits/${edit}/restore`, { method: "POST", headers: seen });

    it("go and come back, but not those deleted before", async () => {
      const [kept, gone] = [await add(), await add()];
      const others = await add("2");
      await send(`/layers/${layer.id}/attachments/${gone}`, { method: "DELETE" });
      await remove("1");
      const live = "select id from karta.attachments where layer_id = $1 and deleted_at is null";
      expect(await sql(live, [layer.id])).toEqual([{ id: others }]);
      expect(code(await post(`/layers/${layer.id}/attachments/${kept}/restore`))).toBe(
        "404 attachment_not_found",
      );
      const restored = await undo(await lastEdit());
      expectDocumented("restoreLayerEdit", 200, restored.body);
      expect(restored.body.data).toBe(await tokenOf());
      expect(ids(await list(ria))).toEqual([kept]);
    });

    it("go when the adding of the feature is undone", async () => {
      const made = await post(`/layers/${layer.id}/items`, {
        properties: { name: "C" },
        geometry: { type: "Point", coordinates: [1, 2] },
      });
      expect(made.body.data).toBe(await tokenOf());
      const fid = String(made.body.item.id);
      const insert = await lastEdit();
      const id = await add(fid);
      expect((await undo(insert, { "if-match": `"${made.body.item.etag}"` })).status).toBe(200);
      const hidden = "select deleted_at is not null as gone from karta.attachments where id = $1";
      expect(await sql(hidden, [id])).toEqual([{ gone: true }]);
      await undo(await lastEdit());
      expect(ids(await list(ria, fid))).toEqual([id]);
    });

    it("don't come back to a feature of other data", async () => {
      await add();
      await remove("1");
      const edit = await lastEdit();
      await replaceData(layer);
      expect((await undo(edit)).status).toBe(409);
      expect(
        await sql("select 1 from karta.attachments where layer_id = $1 and deleted_at is null", [
          layer.id,
        ]),
      ).toEqual([]);
    });
  });

  describe("on maps", () => {
    it("follow the map's sharing and its filter", async () => {
      const [one, two] = [await add("1"), await add("2")];
      const data = await tokenOf();
      const open = await newMap(layer, "public");
      const filtered = await newMap(layer, "public", WEST);
      const broken = await newMap(layer, "public", { attr: "nothing", op: "eq", value: 1 });
      const closed = await newMap(layer, "private");
      expect(await pub(asked(layer, "1", data))).toBe("404 layer_not_found");
      expect(ids(await pub(through(open, layer, "2", data)))).toEqual([two]);
      expect(ids(await pub(through(filtered, layer, "1", data)))).toEqual([one]);
      expect(await pub(through(filtered, layer, "2", data))).toEqual([]);
      expect(await pub(through(broken, layer, "1", data))).toEqual([]);
      expect(await pub(through(closed, layer, "1", data))).toBe("404 map_not_found");
      expect(ids(await pub(through(closed, layer, "1", data), closed.secret))).toEqual([one]);
      expect(await pub(through(closed, layer, "1", data), open.secret)).toBe("404 map_not_found");
      const elsewhere = await newLayer();
      expect(await pub(through(open, elsewhere, "1", data), eve)).toBe("404 layer_not_found");

      const style = await pub(`/maps/${open.slug}/style.json?basemap=none`);
      expect(style.metadata["karta:layers"][0].attachments).toEqual({ data, idAttribute: null });
    });

    it("private ones are for people who read the layer themselves", async () => {
      const id = await add();
      const data = await tokenOf();
      await send(`/layers/${layer.id}`, {
        method: "PATCH",
        body: { attachments: { private: true } },
      });
      const map = await newMap(layer, "public");
      const stranger = await addPerson(testDb, `Sam${Date.now()}`, "viewer");
      const friends = await addTeam(testDb, `Friends ${Date.now()}`);
      const friend = await addPerson(testDb, `Fay${Date.now()}`, "viewer", [friends]);
      await sql("insert into karta.map_teams (map_id, team_id, grants) values ($1, $2, true)", [
        map.id,
        friends.id,
      ]);
      const at = through(map, layer, "1", data);
      const inStyle = async (who?: CurrentUser | string) =>
        (await pub(`/maps/${map.slug}/style.json?basemap=none`, who)).metadata["karta:layers"][0]
          .attachments;
      for (const who of [undefined, map.secret, stranger, friend]) {
        expect(await pub(at, who)).toEqual([]);
        expect(await inStyle(who)).toBeUndefined();
      }
      expect(ids(await pub(at, ria))).toEqual([id]);
      expect(await inStyle(ria)).toMatchObject({ data });
      // Nor may a shared cache give one caller's style to another.
      const res = await api.app.request(`/pub/maps/${map.slug}/style.json?basemap=none`);
      expect(res.headers.get("cache-control")).toBe("private, no-cache");
      // Also on a public layer: signed-in people only.
      await sql("update karta.layers set visibility = 'public' where id = $1", [layer.id]);
      expect(await pub(asked(layer, "1", data))).toEqual([]);
      expect(ids(await pub(asked(layer, "1", data), stranger))).toEqual([id]);
    });
  });

  describe("and new data", () => {
    /** An upload that has arrived, to replace the layer's data with. */
    async function upload(): Promise<string> {
      const { upload } = await api.uploads.create(
        { filename: "a.geojson", size: 10, contentType: "" },
        ada,
      );
      const [row] = await sql("select storage_key from karta.uploads where id = $1", [upload.id]);
      api.storage.objects.set(row.storage_key, 10);
      return upload.id;
    }
    const complete = (id: string, body: object) =>
      post(`/uploads/${id}/complete`, { replaceLayerId: layer.id, ...body }, ada);

    it("asks before a replace removes them, also hidden ones", async () => {
      await add();
      await sql("update karta.layers set attachments_enabled = false where id = $1", [layer.id]);
      const id = await upload();
      expect(code(await post(`/uploads/${id}/complete`, { dropAttachments: true }, ada))).toBe(
        "400 invalid_body",
      );
      const refused = await complete(id, {});
      expect(code(refused)).toBe("409 attachments_lost");
      expect(refused.body.count).toBe(1);
      // Said when an upload starts, too, so that the file isn't sent for nothing.
      const file = { filename: "b.geojson", size: 10, contentType: "", replaceLayerId: layer.id };
      const early = await post("/uploads", file, ada);
      expect(code(early)).toBe("409 attachments_lost");
      expect(early.body.count).toBe(1);
      expect((await post("/uploads", { ...file, dropAttachments: true }, ada)).status).toBe(201);
      const done = await complete(id, { dropAttachments: true });
      expect(done.status, JSON.stringify(done.body)).toBe(200);
      const [job] = await sql("select payload from karta.jobs where id = $1", [done.body.job.id]);
      expect(job.payload).toMatchObject({ layer_id: layer.id, drop_attachments: true });
    });

    it("never tries an agreed replace again while there are any, whatever their age", async () => {
      const old = await add();
      const at = `/layers/${layer.id}/attachments/${old}`;
      await send(at, { method: "DELETE" });
      const { job } = (await complete(await upload(), { dropAttachments: true })).body;
      const fail = () => sql("update karta.jobs set status = 'failed' where id = $1", [job.id]);
      await fail();
      expect((await post(`/jobs/${job.id}/retry`, {}, ada)).status).toBe(200);
      await fail();
      // It was there before anyone agreed, but deleted: nobody knew of it.
      expect((await post(`${at}/restore`)).status).toBe(200);
      const again = await post(`/jobs/${job.id}/retry`, {}, ada);
      expect(code(again)).toBe("409 attachments_lost");
      expect(again.body.count).toBe(1);
      expect((await complete(await upload(), { dropAttachments: true })).status).toBe(200);
    });

    it("has either attachments or a schedule that loads a file", async () => {
      const schedule = (l: Layer) =>
        send(`/layers/${l.id}/schedule`, {
          method: "PUT",
          body: { url: "https://data.example/a.geojson", every: "day" },
        });
      const turn = (l: Layer, enabled: boolean) =>
        send(`/layers/${l.id}`, { method: "PATCH", body: { attachments: { enabled } } });
      expect(code(await schedule(layer))).toBe("409 attachments_on");
      await add();
      await turn(layer, false);
      expect(code(await schedule(layer))).toBe("409 attachments_on");
      const other = await newLayer(false);
      const set = await schedule(other);
      expect(set.status, JSON.stringify(set.body)).toBe(200);
      expect(code(await turn(other, true))).toBe("409 schedule_set");
      // Should both ever be: a run is refused with the reason, and drops nothing.
      await sql("update karta.layers set attachments_enabled = true where id = $1", [other.id]);
      await add("1", other);
      expect(code(await post(`/layers/${other.id}/schedule/run`))).toBe("409 attachments_lost");
      const { id } = (
        await api.uploads.create({ filename: "a.geojson", size: 1, contentType: "" }, ada)
      ).upload;
      await expect(
        db.transaction((tx) =>
          api.uploads.recordReplace(tx, id, { layerId: other.id, kind: "vector" }),
        ),
      ).rejects.toMatchObject({ code: "attachments_lost" });
    });

    it("counts them for who manages the layer", async () => {
      await add();
      const gone = await add();
      await send(`/layers/${layer.id}/attachments/${gone}`, { method: "DELETE" });
      const sum = await send(`/layers/${layer.id}/attachments/summary`);
      expectDocumented("getAttachmentSummary", 200, sum.body);
      expect(sum.body).toEqual({ count: 1, bytes: 120 });
      const stored = async () => {
        const { objects } = await storageUse(db);
        return objects.attachments + objects.attachment_versions;
      };
      const before = await stored();
      await add("2");
      expect((await stored()) - before).toBe(120);
    });
  });

  describe("the layer's settings", () => {
    const patch = (l: Layer, body: object) =>
      send(`/layers/${l.id}`, { method: "PATCH", body, as: ada });

    it("only for layers Karta may edit, without a new revision", async () => {
      const [before] = await sql("select revision from karta.layers where id = $1", [layer.id]);
      const on = await patch(layer, { attachments: { private: true } });
      expect(on.body.layer).toMatchObject({
        attachments: { enabled: true, private: true },
        revision: Number(before.revision),
      });
      await sql("update karta.layers set primary_key = null where id = $1", [layer.id]);
      expect(code(await patch(layer, { attachments: { enabled: true } }))).toBe(
        "409 attachments_not_supported",
      );
      expect((await patch(layer, { attachments: { enabled: false } })).status).toBe(200);
    });

    it("keeps the feature id while there are any", async () => {
      await sql(`alter table karta_data.${layer.table} alter name set not null, add unique (name)`);
      const [{ primary_key: key }] = await sql(
        "select primary_key from karta.layers where id = $1",
        [layer.id],
      );
      const id = await add();
      expect(code(await patch(layer, { featureIdColumn: "name" }))).toBe("409 attachments_exist");
      expect((await patch(layer, { featureIdColumn: key })).status).toBe(200);
      await send(`/layers/${layer.id}/attachments/${id}`, { method: "DELETE" });
      expect((await patch(layer, { featureIdColumn: "name" })).status).toBe(200);
    });

    it("lets none come back once the feature id was another", async () => {
      await sql(`alter table karta_data.${layer.table} alter name set not null, add unique (name)`);
      const id = await add();
      await send(`/layers/${layer.id}/attachments/${id}`, { method: "DELETE" });
      for (const featureIdColumn of ["name", null]) {
        expect((await patch(layer, { featureIdColumn })).status).toBe(200);
      }
      expect(code(await post(`/layers/${layer.id}/attachments/${id}/restore`))).toBe(
        "404 attachment_not_found",
      );
      expect(await list(eve, "1", layer, "&deleted=true")).toEqual([]);
    });

    it("lets a key make them private, never open them to others", async () => {
      const { secret } = await api.apiKeys.createPersonalKey(
        { name: "Script", access: "write", expiresAt: new Date(Date.now() + 86_400_000) },
        eve.id,
      );
      const byKey = async (l: Layer, attachments: object) => {
        const res = await api.app.request(`/api/layers/${l.id}`, {
          method: "PATCH",
          headers: { authorization: `Bearer ${secret}`, "content-type": "application/json" },
          body: JSON.stringify({ attachments }),
        });
        const body: Json = await res.json();
        return res.status === 200 ? body.layer.attachments : `${res.status} ${body.error}`;
      };
      const off = await newLayer(false);
      const no = "403 key_not_allowed";
      expect(await byKey(off, { enabled: true })).toBe(no);
      expect(await byKey(off, { enabled: true, private: false })).toBe(no);
      expect(await byKey(off, { enabled: true, private: true })).toEqual({
        enabled: true,
        private: true,
      });
      expect(await byKey(off, { private: false })).toBe(no);
      expect(await byKey(off, { enabled: false })).toEqual({ enabled: false, private: true });
      expect(await byKey(off, { enabled: true })).toEqual({ enabled: true, private: true });
      expect(await byKey(layer, { private: true })).toEqual({ enabled: true, private: true });
    });

    it("builds a published layer again when its build doesn't say its data", async () => {
      const jobsAfterTurningOn = async (table: string | null) => {
        const l = await newLayer(false);
        await publish(l, table);
        expect((await patch(l, { attachments: { enabled: true } })).status).toBe(200);
        return sql(
          "select payload from karta.jobs where type = 'vector_tile_build' and layer_id = $1",
          [l.id],
        );
      };
      expect(await jobsAfterTurningOn(null)).toHaveLength(1);
      expect(await jobsAfterTurningOn("known")).toEqual([]);
    });
  });

  describe("its job", () => {
    async function sent(): Promise<{ id: string; job: string; status: string }> {
      const data = await tokenOf();
      const made = await post(`/layers/${layer.id}/items/1/attachments`, { data, ...PHOTO });
      const { id } = made.body.attachment;
      api.storage.objects.set(`attachments/${layer.id}/${id}/original`, 100);
      const done = await post(`/layers/${layer.id}/attachments/${id}/complete`);
      const [job] = await sql("select id from karta.jobs where payload ->> 'attachment_id' = $1", [
        id,
      ]);
      return { id, job: job.id, status: done.body.attachment.status };
    }

    it("is hidden among the jobs, and never retried", async () => {
      const { job } = await sent();
      const has = async (query: string) =>
        (await send(`/jobs${query}`)).body.jobs.some((j: Json) => j.id === job);
      expect(await has("")).toBe(false);
      expect(await has("?maintenance=true")).toBe(true);
      expect((await post(`/jobs/${job}/cancel`)).status).toBe(200);
      expect((await list(eve))[0]).toMatchObject({
        status: "failed",
        error: "The file could not be processed. Add it again.",
      });
      expect(await list(ria)).toEqual([]);
      expect(code(await post(`/jobs/${job}/retry`))).toBe("409 job_not_retryable");
    });

    it("frees its attachment when it can't start or is lost", async () => {
      api.queue.failWith = new Error("Hatchet is away");
      const first = await sent();
      api.queue.failWith = undefined;
      expect(first.status).toBe("failed");

      const { job } = await sent();
      const [{ hatchet_run_id: run }] = await sql(
        "update karta.jobs set updated_at = now() - interval '1 hour' where id = $1 returning hatchet_run_id",
        [job],
      );
      api.queue.states.set(run, "ended");
      await api.jobs.failLost({ olderThanMs: 60_000 });
      expect((await list(eve)).map((a: Json) => a.status)).toEqual(["failed", "failed"]);
    });
  });

  it("tells webhooks once it is seen, and once it goes", async () => {
    await sql(
      `insert into karta.webhooks (name, url, secret_ciphertext, events, layer_ids)
       values ('Hook', 'https://hooks.example/', '', '{layer.updated}', $1)`,
      [[layer.id]],
    );
    const told = async () => {
      const rows = await sql("delete from karta.webhook_deliveries returning *");
      rows.forEach(expectWebhookBody);
      return rows.length;
    };
    const data = await tokenOf();
    const made = await post(`/layers/${layer.id}/items/1/attachments`, { data, ...PHOTO });
    const { id } = made.body.attachment;
    const at = `/layers/${layer.id}/attachments/${id}`;
    expect(await told()).toBe(0);
    await process(id);
    expect(await told()).toBe(1);
    await send(at, { method: "PATCH", body: { caption: "x" } });
    expect(await told()).toBe(0);
    await send(at, { method: "DELETE" });
    expect(await told()).toBe(1);
    await send(`${at}?forGood=true`, { method: "DELETE" });
    expect(await told()).toBe(0);
    await add();
    await add();
    await told();
    await sql("delete from karta.attachments where layer_id = $1", [layer.id]);
    expect(await told()).toBe(1);
    await send(`/layers/${layer.id}`, {
      method: "PATCH",
      body: { attachments: { private: true } },
    });
    expect(await told()).toBe(1);
    await sql("delete from karta.webhooks");
  });
});
