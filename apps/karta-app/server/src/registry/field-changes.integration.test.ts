/**
 * Changing the fields of an uploaded layer (D-178) and layers that start empty
 * (D-179), through the whole /api: what is refused, the job that is recorded,
 * what else waits for it, and what the usage list says to whom. The worker's
 * half is tests/test_fields_integration.py; auth/matrix.integration.test.ts has
 * who may call which route.
 */
import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createDb, type Db } from "../db/client.js";
import { setupDatabase } from "../db/setup.js";
import type { KeyAccess } from "../keys/use.js";
import { addUploadLayer, givePermission, TEST_APP_URL, testApi } from "../testing/api.js";
import { expectDocumented } from "../testing/openapi.js";
import { addPerson, addTeam, type TestTeam } from "../testing/people.js";
import { adminUrl, createTestDatabase, type TestDatabase } from "../testing/pg.js";

const WEST = { attr: "region", op: "eq", value: "West" };

describe.skipIf(!adminUrl)("changing a layer's fields (integration)", () => {
  let testDb: TestDatabase;
  let db: Db;
  let api: ReturnType<typeof testApi>;
  let planners: TestTeam;
  let readers: TestTeam;
  let others: TestTeam;
  let admin: string;
  /** A publisher whose team manages the layer. */
  let mia: string;
  let layer: { id: string; table: string };
  const keys = {} as Record<KeyAccess, string>;
  let adminKey: string;

  const sql = async (text: string, params?: unknown[]) =>
    (await testDb.query("superuser", text, params)).rows;

  beforeAll(async () => {
    testDb = await createTestDatabase();
    await setupDatabase({
      migrationDatabaseUrl: testDb.urlFor("karta_owner"),
      dataSchema: "karta_data",
    });
    planners = await addTeam(testDb, "Planners");
    readers = await addTeam(testDb, "Readers");
    others = await addTeam(testDb, "Others");
    admin = (await addPerson(testDb, "Ada", "admin")).id;
    mia = (await addPerson(testDb, "Mia", "publisher", [planners])).id;
    db = createDb(testDb.urlFor("karta_app"), "10s");
    api = testApi(db);
    const make = async (access: KeyAccess, who: string) =>
      (
        await api.apiKeys.createPersonalKey(
          { name: access, access, expiresAt: new Date(Date.now() + 86_400_000) },
          who,
        )
      ).secret;
    keys.read = await make("read", mia);
    keys.write = await make("write", mia);
    adminKey = await make("write", admin);
  });
  afterAll(async () => {
    await db?.$client.end();
    await testDb?.drop();
  });
  beforeEach(async () => {
    layer = await addUploadLayer(testDb);
    await givePermission(testDb, planners.id, layer.id, ["read", "manage"]);
  });

  async function call(
    method: string,
    path: string,
    body?: unknown,
    who: string | { key: string } = mia,
  ) {
    const res = await api.app.request(`/api${path}`, {
      method,
      headers: {
        ...(typeof who === "string"
          ? { origin: TEST_APP_URL, "x-test-user": who }
          : { authorization: `Bearer ${who.key}` }),
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const text = await res.text();
    // biome-ignore lint/suspicious/noExplicitAny: response bodies are checked field by field.
    const json: any = text ? JSON.parse(text) : undefined;
    return { status: res.status, body: json, said: `${res.status} ${json?.error ?? "ok"}` };
  }
  const said = async (...args: Parameters<typeof call>) => (await call(...args)).said;
  const fields = (rest = "") => `/layers/${layer.id}/fields${rest}`;
  const add = (name: string, who?: Parameters<typeof call>[3], type = "text") =>
    call("POST", fields(), { name, type }, who);

  /** As the worker leaves a job. */
  const end = (id: string, status = "succeeded") =>
    sql("update karta.jobs set status = $2::karta.job_status, finished_at = now() where id = $1", [
      id,
      status,
    ]);
  const openJob = async (type: string, payload: object = {}) =>
    (
      await sql(
        `insert into karta.jobs (type, status, layer_id, payload, created_by)
         values ($1, 'running', $2, $3, $4) returning id`,
        [type, layer.id, JSON.stringify({ layer_id: layer.id, ...payload }), mia],
      )
    )[0].id as string;
  const payloadOf = async (id: string) =>
    (await sql("select payload from karta.jobs where id = $1", [id]))[0].payload;
  const addMap = async (owner: string, filter: unknown, shared?: TestTeam) => {
    const [map] = await sql(
      "insert into karta.maps (slug, title, owner_id) values ($1, $2, $3) returning id, title",
      [randomUUID(), `Map ${randomUUID()}`, owner],
    );
    await sql(
      "insert into karta.map_layers (map_id, layer_id, position, filter) values ($1, $2, 0, $3)",
      [map.id, layer.id, filter === null ? null : JSON.stringify(filter)],
    );
    if (shared) {
      await sql("insert into karta.map_teams (map_id, team_id, grants) values ($1, $2, false)", [
        map.id,
        shared.id,
      ]);
    }
    return map as { id: string; title: string };
  };

  it("records one job for each change, with what the worker needs, and starts it", async () => {
    const added = await add("  Height ", mia, "decimal");
    expect(added.status).toBe(202);
    expectDocumented("addLayerField", 202, added.body);
    expect(added.body.job).toMatchObject({
      type: "layer_fields",
      status: "queued",
      layerId: layer.id,
      createdBy: { id: mia, name: "Mia" },
    });
    expect(await payloadOf(added.body.job.id)).toEqual({
      job_id: added.body.job.id,
      layer_id: layer.id,
      action: "add",
      name: "Height",
      type: "decimal",
    });
    expect(api.queue.enqueued.at(-1)?.task).toBe("layer_fields");
    await end(added.body.job.id);

    const renamed = await call("PATCH", fields("/name"), { name: "Label" });
    expect(renamed.status).toBe(202);
    expect(await payloadOf(renamed.body.job.id)).toMatchObject({
      action: "rename",
      name: "name",
      new_name: "Label",
    });
    await end(renamed.body.job.id);

    const removed = await call("DELETE", fields("/region"));
    expect(removed.status).toBe(202);
    expect(await payloadOf(removed.body.job.id)).toMatchObject({
      action: "remove",
      name: "region",
    });
  });

  it("refuses names a field can't have, and changes nothing", async () => {
    expect((await add("a{b}")).said).toBe("422 invalid_field_name");
    expect((await add("")).said).toBe("422 invalid_field_name");
    expect((await add("NAME")).said).toBe("409 field_name_taken");
    expect((await add("karta_fid")).said).toBe("409 field_name_taken");
    expect((await add("Geom")).said).toBe("409 field_name_taken");
    expect(await said("POST", fields(), { name: "x", type: "json" })).toBe("400 invalid_body");
    expect(await said("PATCH", fields("/name"), { name: "Region" })).toBe("409 field_name_taken");
    expect(await said("PATCH", fields("/name"), { name: "name" })).toBe("409 field_name_taken");
    expect(await said("PATCH", fields("/nope"), { name: "x" })).toBe("404 field_not_found");
    expect(await said("PATCH", fields("/karta_fid"), { name: "x" })).toBe("404 field_not_found");
    expect(await said("DELETE", fields("/geom"))).toBe("404 field_not_found");
    expect(await said("GET", fields("/geom/usage"))).toBe("404 field_not_found");
    expect(await sql("select 1 from karta.jobs where layer_id = $1", [layer.id])).toEqual([]);
    // Only the case: the same field.
    expect((await call("PATCH", fields("/name"), { name: "Name" })).status).toBe(202);
  });

  it("finds a field by its exact name, however it must be written in an address", async () => {
    const name = 'Größe / "a%b"?';
    await sql(
      "update karta.layers set attributes = attributes || jsonb_build_object('name', $2::text, 'type', 'text') where id = $1",
      [layer.id, name],
    );
    const path = fields(`/${encodeURIComponent(name)}`);
    expect((await call("GET", `${path}/usage`)).status).toBe(200);
    const renamed = await call("PATCH", path, { name: "size" });
    expect(renamed.status).toBe(202);
    expect((await payloadOf(renamed.body.job.id)).name).toBe(name);
  });

  it("stops at 200 fields, without the key", async () => {
    const names = Array.from({ length: 199 }, (_, i) => ({ name: `f${i}`, type: "text" }));
    const attributes = [{ name: "karta_fid", type: "bigint" }, ...names];
    const set = (list: unknown) =>
      sql("update karta.layers set attributes = $2 where id = $1", [
        layer.id,
        JSON.stringify(list),
      ]);
    await set([...attributes, { name: "last", type: "text" }]);
    expect((await add("more")).said).toBe("422 too_many_fields");
    await set(attributes);
    expect((await add("more")).status).toBe(202);
  });

  it("is only for vector layers that own a table of the data schema", async () => {
    for (const change of ["source_type = 'postgis_table'", "source_schema = 'city'"]) {
      layer = await addUploadLayer(testDb);
      await sql(`update karta.layers set ${change} where id = $1`, [layer.id]);
      expect((await add("x", admin)).said).toBe("422 fields_not_supported");
      expect(await said("PATCH", fields("/name"), { name: "x" }, admin)).toBe(
        "422 fields_not_supported",
      );
      expect(await said("DELETE", fields("/name"), undefined, admin)).toBe(
        "422 fields_not_supported",
      );
    }
  });

  it("lets a write key add a field, and never rename or remove one, its retry included", async () => {
    for (const key of [keys.write, adminKey]) {
      expect(await said("PATCH", fields("/name"), { name: "x" }, { key })).toBe(
        "403 key_not_allowed",
      );
      expect(await said("DELETE", fields("/name"), undefined, { key })).toBe("403 key_not_allowed");
    }
    expect((await add("x", { key: keys.read })).said).toBe("403 key_read_only");
    expect((await call("GET", fields("/name/usage"), undefined, { key: keys.read })).status).toBe(
      200,
    );
    const added = await add("x", { key: keys.write });
    expect(added.status).toBe(202);
    await end(added.body.job.id, "failed");
    expect(
      (await call("POST", `/jobs/${added.body.job.id}/retry`, undefined, { key: keys.write }))
        .status,
    ).toBe(200);
    await end(added.body.job.id, "failed");
    const removed = await call("DELETE", fields("/name"));
    await end(removed.body.job.id, "failed");
    for (const key of [keys.write, adminKey]) {
      expect(await said("POST", `/jobs/${removed.body.job.id}/retry`, undefined, { key })).toBe(
        "403 key_not_allowed",
      );
    }
    expect((await call("POST", `/jobs/${removed.body.job.id}/retry`)).status).toBe(200);
  });

  describe("beside other work on the layer", () => {
    it("waits for a replace, a build and another field change; for an export only to rename or remove", async () => {
      for (const type of ["vector_ingest", "vector_tile_build", "layer_fields", "export"]) {
        const job = await openJob(type);
        const rest = type === "export" ? "202 ok" : "409 layer_busy";
        expect(await said("PATCH", fields("/name"), { name: "x" }), type).toBe("409 layer_busy");
        expect(await said("DELETE", fields("/name")), type).toBe("409 layer_busy");
        const added = await add("x");
        expect(added.said, type).toBe(rest);
        await end(job, "failed");
        if (added.body.job) await end(added.body.job.id, "failed");
      }
      // The tile cache's sweep reads no columns.
      await openJob("tile_cache_purge");
      expect((await call("PATCH", fields("/name"), { name: "x" })).status).toBe(202);
    });

    it("keeps a replace, a build, an export and their retries out while it is open", async () => {
      const ingest = await openJob("vector_ingest");
      const build = await openJob("vector_tile_build");
      await end(ingest, "failed");
      await end(build, "failed");
      await givePermission(testDb, planners.id, layer.id, ["export"]);
      expect((await add("x")).status).toBe(202);

      const upload = randomUUID();
      await sql(
        `insert into karta.uploads (id, storage_key, filename, size, content_type, status, uploaded_by, team_id)
         values ($1, $2, 'a.geojson', 10, 'application/geo+json', 'pending', $3, $4)`,
        [upload, `uploads/${upload}/a.geojson`, mia, planners.id],
      );
      api.storage.objects.set(`uploads/${upload}/a.geojson`, 10);
      const replace = await call("POST", `/uploads/${upload}/complete`, {
        replaceLayerId: layer.id,
      });
      expect(replace.said).toBe("409 layer_busy");
      expect(await said("POST", `/layers/${layer.id}/publish`, {})).toBe("409 layer_busy");
      expect(await said("POST", `/layers/${layer.id}/exports`, { format: "geojson" })).toBe(
        "409 layer_busy",
      );
      expect(await said("POST", `/jobs/${ingest}/retry`)).toBe("409 layer_busy");
      expect(await said("POST", `/jobs/${build}/retry`)).toBe("409 layer_busy");
    });

    it("is tried again only when nothing else is open", async () => {
      const removed = await call("DELETE", fields("/name"));
      const id = removed.body.job.id;
      await end(id, "failed");
      const other = await openJob("export");
      expect(await said("POST", `/jobs/${id}/retry`)).toBe("409 layer_busy");
      await end(other);
      expect(await said("POST", `/jobs/${id}/retry`)).toBe("200 ok");
    });

    it("starts one of two changes asked for at once", async () => {
      const both = await Promise.all([
        call("PATCH", fields("/name"), { name: "x" }),
        call("DELETE", fields("/region")),
      ]);
      expect(both.map((r) => r.said).sort()).toEqual(["202 ok", "409 layer_busy"]);
    });

    it("renames no field of a published layer, but adds and removes them", async () => {
      const [build] = await sql(
        `insert into karta.builds (id, layer_id, format, storage_key, size, min_zoom, max_zoom)
         values (gen_random_uuid(), $1, 'pmtiles', $2, 1, 0, 9) returning id`,
        [layer.id, `builds/${randomUUID()}`],
      );
      await sql("update karta.layers set mode = 'published', current_build_id = $2 where id = $1", [
        layer.id,
        build.id,
      ]);
      expect(await said("PATCH", fields("/name"), { name: "x" })).toBe("409 layer_published");
      const added = await add("x");
      expect(added.status).toBe(202);
      await end(added.body.job.id);
      expect((await call("DELETE", fields("/name"))).status).toBe(202);
    });
  });

  it("and a schedule that reloads from an address keep each other out (D-176)", async () => {
    const path = `/layers/${layer.id}/schedule`;
    const daily = { every: "day", url: "https://data.example/a.geojson" };
    const open = await openJob("layer_fields");
    expect(await said("PUT", path, daily)).toBe("409 layer_busy");
    // One that stays off is no danger.
    expect(await said("PUT", path, { ...daily, enabled: false })).toBe("200 ok");
    expect(await said("PUT", path, { ...daily, enabled: true })).toBe("409 layer_busy");
    await end(open, "failed");
    expect(await said("PUT", path, { ...daily, enabled: true })).toBe("200 ok");
    expect(await said("POST", fields(), { name: "height", type: "text" })).toBe(
      "409 layer_scheduled",
    );
    expect(await said("POST", `/jobs/${open}/retry`)).toBe("409 layer_scheduled");
    // By hand only is a reload too.
    expect(await said("PUT", path, { ...daily, every: null })).toBe("200 ok");
    expect((await add("height")).said).toBe("409 layer_scheduled");
    expect(await said("DELETE", path)).toBe("204 ok");
    expect((await add("height")).status).toBe(202);
  });

  it("lets a freed name rest on a layer without row rules too", async () => {
    const removed = await call("DELETE", fields("/name"));
    await sql(
      `update karta.layers set attributes =
         (select jsonb_agg(a) from jsonb_array_elements(attributes) a where a->>'name' <> 'name')
       where id = $1`,
      [layer.id],
    );
    await end(removed.body.job.id);
    expect((await add("name")).said).toBe("409 layer_busy");
    await sql("update karta.jobs set finished_at = now() - interval '2 minutes' where id = $1", [
      removed.body.job.id,
    ]);
    expect((await add("name")).status).toBe(202);
  });

  describe("a row rule on the layer", () => {
    beforeEach(() => givePermission(testDb, readers.id, layer.id, ["read"], WEST));

    it("lets no other field take a name it has, or had until a moment ago", async () => {
      const renamed = await call("PATCH", fields("/region"), { name: "area" });
      expect(renamed.status).toBe(202);
      // What the worker does to the layer; the rule in a replica's cache may still say `region`.
      await sql(
        `update karta.layers set attributes = replace(attributes::text, '"region"', '"area"')::jsonb where id = $1`,
        [layer.id],
      );
      await sql(
        `update karta.permissions set row_filter = '{"attr":"area","op":"eq","value":"West"}'
         where layer_id = $1 and row_filter is not null`,
        [layer.id],
      );
      await end(renamed.body.job.id);
      expect((await add("region")).said).toBe("409 layer_busy");
      expect(await said("PATCH", fields("/name"), { name: "region" })).toBe("409 layer_busy");
      await sql("update karta.jobs set finished_at = now() - interval '2 minutes' where id = $1", [
        renamed.body.job.id,
      ]);
      expect((await add("region")).status).toBe(202);
    });

    it("may have its field renamed straight back", async () => {
      const renamed = await call("PATCH", fields("/name"), { name: "label" });
      await sql(
        `update karta.layers set attributes = replace(attributes::text, '"name": "name"', '"name": "label"')::jsonb where id = $1`,
        [layer.id],
      );
      await end(renamed.body.job.id);
      expect((await call("PATCH", fields("/label"), { name: "name" })).status).toBe(202);
    });

    it("keeps a name that only a rule still has", async () => {
      await sql(
        `update karta.permissions set row_filter = '{"attr":"gone","op":"eq","value":1}'
         where layer_id = $1 and row_filter is not null`,
        [layer.id],
      );
      expect((await add("gone")).said).toBe("409 field_name_taken");
    });
  });

  describe("what uses a field", () => {
    const NAMED = { attr: "name", op: "eq", value: "A" };

    it("lists styles, settings and maps, and only counts maps and rules one can't see", async () => {
      const [style] = await sql(
        "insert into karta.styles (layer_id, name, spec) values ($1, 'By name', $2) returning id",
        [
          layer.id,
          JSON.stringify({
            layers: [{ id: "a", type: "symbol", layout: { "text-field": "No. {name}" } }],
          }),
        ],
      );
      await sql(
        `update karta.layers set popup_title = 'name', search_attributes = '{name}',
           time_attribute = 'name', feature_id_column = 'name' where id = $1`,
        [layer.id],
      );
      const mine = await addMap(mia, { all: [NAMED, WEST] });
      const shared = await addMap(admin, NAMED, planners);
      const secret = await addMap(admin, NAMED, others);
      await addMap(mia, WEST);
      const own = await addMap(mia, null);
      await sql("update karta.map_layers set style = $2 where map_id = $1", [
        own.id,
        JSON.stringify({ layers: [{ id: "a", type: "fill", filter: ["has", "name"] }] }),
      ]);
      await givePermission(testDb, readers.id, layer.id, ["read"], NAMED);

      const usage = await call("GET", fields("/name/usage"));
      expect(usage.status).toBe(200);
      expectDocumented("getLayerFieldUsage", 200, usage.body);
      expect(usage.body).toEqual({
        styles: [{ id: style.id, name: "By name", uses: ["label"] }],
        maps: [mine, shared].sort((a, b) => (a.title < b.title ? -1 : 1)),
        otherMaps: 1,
        mapStyles: 1,
        // That map's own style names it in a filter: without the field it draws nothing.
        mapStyleUses: ["filter"],
        mapBlocks: 0,
        rowRules: 1,
        settings: ["fields", "search", "time", "featureId"],
      });
      const text = JSON.stringify(usage.body);
      for (const hidden of [secret.id, secret.title, readers.id, readers.name]) {
        expect(text).not.toContain(hidden);
      }
      const all = await call("GET", fields("/name/usage"), undefined, admin);
      expect(all.body.maps).toHaveLength(3);
      expect(all.body.otherMaps).toBe(0);
    });

    it("keeps a field that a row rule, a map's filter or the feature id needs", async () => {
      const secret = await addMap(admin, NAMED);
      const byMap = await call("DELETE", fields("/name"));
      expect(byMap.said).toBe("409 field_in_use");
      expect(byMap.body.usage).toMatchObject({ maps: [], otherMaps: 1, rowRules: 0 });
      expect(JSON.stringify(byMap.body)).not.toContain(secret.title);
      await sql("delete from karta.maps where id = $1", [secret.id]);

      await givePermission(testDb, readers.id, layer.id, ["read"], NAMED);
      const byRule = await call("DELETE", fields("/name"));
      expect(byRule.said).toBe("409 field_in_use");
      expect(byRule.body.usage.rowRules).toBe(1);
      expect(JSON.stringify(byRule.body)).not.toContain(readers.name);
      await sql("delete from karta.permissions where layer_id = $1 and row_filter is not null", [
        layer.id,
      ]);

      await sql("update karta.layers set feature_id_column = 'name' where id = $1", [layer.id]);
      const byId = await call("DELETE", fields("/name"));
      expect(byId.body.usage.settings).toEqual(["featureId"]);
      await sql(
        "update karta.layers set feature_id_column = null, popup_title = 'name' where id = $1",
        [layer.id],
      );
      // Settings and styles don't hold it back.
      expect((await call("DELETE", fields("/name"))).status).toBe(202);
    });
  });

  describe("saves from before the change", () => {
    const SPEC = { layers: [{ id: "a", type: "circle", paint: { "circle-radius": 4 } }] };

    it("refuses a style that was changed since it was read, when told what was read", async () => {
      const made = await call("POST", `/layers/${layer.id}/styles`, { name: "S", spec: SPEC });
      expect(made.status).toBe(201);
      const { style } = made.body;
      const path = `/layers/${layer.id}/styles/${style.id}`;
      // As a rename of a field does it.
      await sql("update karta.styles set updated_at = now() + interval '1 second' where id = $1", [
        style.id,
      ]);
      const stale = await call("PATCH", path, { spec: SPEC, updatedAt: style.updatedAt });
      expect(stale.said).toBe("409 style_changed");
      const now = (await call("GET", path)).body.style;
      const saved = await call("PATCH", path, { spec: SPEC, updatedAt: now.updatedAt });
      expect(saved.status).toBe(200);
      // The answer's is what the next save sends.
      expect(
        (await call("PATCH", path, { name: "T", updatedAt: saved.body.style.updatedAt })).status,
      ).toBe(200);
      // Left out: the last save wins, as before.
      expect((await call("PATCH", path, { spec: SPEC })).status).toBe(200);
      expect(await said("PATCH", path, { spec: SPEC, updatedAt: "yesterday" })).toBe(
        "400 invalid_body",
      );
    });

    it("refuses field settings that were changed since they were read, when told what was read", async () => {
      const path = `/layers/${layer.id}`;
      const read = (await call("GET", path)).body.layer.fields;
      const theirs = [{ name: "name", label: "Name", rules: { maxLength: 9, required: true } }];
      const mine = [{ name: "name", label: "Mine" }];
      const first = await call("PATCH", path, { fields: theirs, previousFields: read });
      expect(first.status).toBe(200);
      expect(await said("PATCH", path, { fields: mine, previousFields: read })).toBe(
        "409 fields_changed",
      );
      const now = (await call("GET", path)).body.layer.fields;
      expect(now).toEqual(theirs);
      expect(await said("PATCH", path, { fields: mine, previousFields: now })).toBe("200 ok");
      // Left out: the last save wins, as before.
      expect(await said("PATCH", path, { fields: theirs })).toBe("200 ok");
      expect(await said("PATCH", path, { fields: [], previousFields: "x" })).toBe(
        "400 invalid_body",
      );
    });

    it("refuses field settings of more than 256 KB", async () => {
      const label = "é".repeat(200);
      const choices = Array.from({ length: 200 }, (_, i) => ({
        value: `${i}${label}`.slice(0, 200),
        label,
      }));
      // Under the limit on each list, over it together.
      await sql(
        `update karta.layers set attributes = attributes || '[{"name":"b","type":"text"}]' where id = $1`,
        [layer.id],
      );
      const path = `/layers/${layer.id}`;
      const field = (name: string) => ({ name, rules: { choices } });
      expect(await said("PATCH", path, { fields: [field("name")] })).toBe("200 ok");
      expect(await said("PATCH", path, { fields: [field("name"), field("b")] })).toBe(
        "413 fields_too_large",
      );
    });

    it("refuses settings whose field goes while they are being saved", async () => {
      // The rename holds the layer while the save waits for it.
      const rename = new pg.Client({ connectionString: testDb.urlFor("karta_worker") });
      await rename.connect();
      try {
        await rename.query("begin");
        await rename.query("select 1 from karta.layers where id = $1 for update", [layer.id]);
        const save = call("PATCH", `/layers/${layer.id}`, { fields: [{ name: "name" }] });
        await expect
          .poll(
            async () =>
              (
                await sql(
                  "select 1 from pg_stat_activity where wait_event_type = 'Lock' and datname = current_database()",
                )
              ).length,
          )
          .toBeGreaterThan(0);
        await rename.query(
          `update karta.layers set attributes = replace(attributes::text, '"name": "name"', '"name": "label"')::jsonb where id = $1`,
          [layer.id],
        );
        await rename.query("commit");
        expect((await save).said).toBe("409 fields_changed");
      } finally {
        await rename.end();
      }
      expect(await said("PATCH", `/layers/${layer.id}`, { fields: [{ name: "name" }] })).toBe(
        "400 invalid_fields",
      );
    });

    it("checks a map's new filter against the names a rename leaves", async () => {
      const map = await addMap(mia, null);
      const [row] = await sql("select * from karta.maps where id = $1", [map.id]);
      const rename = new pg.Client({ connectionString: testDb.urlFor("karta_worker") });
      await rename.connect();
      try {
        await rename.query("begin");
        await rename.query("select 1 from karta.layers where id = $1 for update", [layer.id]);
        const save = call("PUT", `/maps/${map.id}`, {
          revision: row.revision,
          slug: row.slug,
          title: row.title,
          basemapId: null,
          noBasemap: false,
          view: null,
          layers: [
            { layerId: layer.id, styleId: null, visible: true, opacity: 1, filter: NAMED_FILTER },
          ],
        });
        await expect
          .poll(
            async () =>
              (
                await sql(
                  "select 1 from pg_stat_activity where wait_event_type = 'Lock' and datname = current_database()",
                )
              ).length,
          )
          .toBeGreaterThan(0);
        await rename.query(
          `update karta.layers set attributes = replace(attributes::text, '"name": "name"', '"name": "label"')::jsonb where id = $1`,
          [layer.id],
        );
        await rename.query("commit");
        const answer = await save;
        expect(answer.status, JSON.stringify(answer.body)).toBeGreaterThanOrEqual(400);
        expect(answer.status).toBeLessThan(500);
      } finally {
        await rename.end();
      }
      const [stored] = await sql("select filter from karta.map_layers where map_id = $1", [map.id]);
      expect(stored.filter).toBeNull();
    });
  });

  describe("a layer that starts empty (D-179)", () => {
    const empty = (more: object = {}) => ({
      title: " Trees ",
      teamId: planners.id,
      geometryType: "point",
      fields: [
        { name: " species ", type: "text" },
        { name: "height", type: "decimal" },
      ],
      ...more,
    });

    it("records the job that makes it", async () => {
      const made = await call("POST", "/layers/empty", empty());
      expect(made.status).toBe(202);
      expectDocumented("createEmptyLayer", 202, made.body);
      expect(made.body.job).toMatchObject({
        type: "layer_create",
        layerId: null,
        createdBy: { id: mia, name: "Mia" },
      });
      expect(await payloadOf(made.body.job.id)).toEqual({
        job_id: made.body.job.id,
        title: "Trees",
        team_id: planners.id,
        geometry_type: "point",
        fields: [
          { name: "species", type: "text" },
          { name: "height", type: "decimal" },
        ],
      });
    });

    it("asks what an upload asks of the team", async () => {
      const ask = (more: object, who: Parameters<typeof call>[3] = mia) =>
        said("POST", "/layers/empty", empty(more), who);
      expect(await ask({ teamId: null })).toBe("422 team_required");
      expect(await ask({ teamId: undefined })).toBe("422 team_required");
      expect(await ask({ teamId: others.id })).toBe("403 not_in_team");
      expect(await ask({ teamId: null }, admin)).toBe("202 ok");
      expect(await ask({ teamId: randomUUID() }, admin)).toBe("422 team_not_found");
      expect(await ask({}, { key: keys.write })).toBe("202 ok");
      expect(await ask({}, { key: keys.read })).toBe("403 key_read_only");
      expect(await ask({ fields: [] })).toBe("202 ok");
      expect(await ask({ title: " " })).toBe("400 invalid_body");
      expect(await ask({ geometryType: "circle" })).toBe("400 invalid_body");
      expect(await ask({ fields: [{ name: "geom", type: "text" }] })).toBe("409 field_name_taken");
    });

    it("is tried again only by someone who may still give the team a layer", async () => {
      const made = await call("POST", "/layers/empty", empty());
      await end(made.body.job.id, "failed");
      const retry = `/jobs/${made.body.job.id}/retry`;
      await sql("delete from karta.team_members where user_id = $1", [mia]);
      expect(await said("POST", retry)).toBe("403 not_in_team");
      await sql("insert into karta.team_members (team_id, user_id) values ($1, $2)", [
        planners.id,
        mia,
      ]);
      expect(await said("POST", retry)).toBe("200 ok");
    });

    it("keeps an extent unknown while the table has other shapes, as one too big to measure", async () => {
      await sql("update karta.layers set extent = null where id = $1", [layer.id]);
      const geometry = { type: "Point", coordinates: [100, 0] };
      const made = await call(
        "POST",
        `/layers/${layer.id}/items`,
        { properties: {}, geometry },
        admin,
      );
      expect(made.status).toBe(201);
      const extent = async () =>
        (await sql("select extent from karta.layers where id = $1", [layer.id]))[0].extent;
      expect(await extent()).toBeNull();
      // The only shape there is, moved: it says it all.
      const { id, etag } = made.body.item;
      await sql(`delete from karta_data.${layer.table} where karta_fid <> $1`, [id]);
      const moved = await api.app.request(`/api/layers/${layer.id}/items/${id}`, {
        method: "PATCH",
        headers: {
          origin: TEST_APP_URL,
          "x-test-user": admin,
          "content-type": "application/json",
          "if-match": `"${etag}"`,
        },
        body: JSON.stringify({ geometry: { type: "Point", coordinates: [90, 1] } }),
      });
      expect(moved.status).toBe(200);
      expect(await extent()).toEqual([90, 1, 90, 1]);
    });

    it("has an extent from its first feature on, which grows with the next", async () => {
      await sql(`truncate karta_data.${layer.table}`);
      await sql("update karta.layers set extent = null where id = $1", [layer.id]);
      const extent = async () =>
        (await sql("select extent from karta.layers where id = $1", [layer.id]))[0].extent;
      const insert = async (geometry: unknown) =>
        expect(
          (await call("POST", `/layers/${layer.id}/items`, { properties: {}, geometry }, admin))
            .status,
        ).toBe(201);
      await insert(null);
      expect(await extent()).toBeNull();
      await insert({ type: "Point", coordinates: [13, 52] });
      expect(await extent()).toEqual([13, 52, 13, 52]);
      await insert({ type: "Point", coordinates: [-5, 60] });
      expect(await extent()).toEqual([-5, 52, 13, 60]);
      await insert({ type: "Point", coordinates: [0, 55] });
      expect(await extent()).toEqual([-5, 52, 13, 60]);
    });
  });

  it("says in the audit log which field, and that a layer started empty", async () => {
    const logged = async () => {
      const [event] = await sql(
        "select action, entity_type, entity_id, title, details from karta.audit_events order by at desc, id desc limit 1",
      );
      return event;
    };
    const parent = { type: "layer", id: layer.id };
    const added = await add(" height ", mia, "decimal");
    expect(await logged()).toEqual({
      action: "create",
      entity_type: "field",
      entity_id: "height",
      title: "height",
      details: { parent, type: "decimal" },
    });
    await end(added.body.job.id, "failed");
    const renamed = await call("PATCH", fields("/name"), { name: "label" });
    expect(await logged()).toEqual({
      action: "rename",
      entity_type: "field",
      entity_id: "name",
      title: "name",
      details: { parent, newName: "label" },
    });
    await end(renamed.body.job.id, "failed");
    await call("DELETE", fields("/region"));
    expect(await logged()).toEqual({
      action: "delete",
      entity_type: "field",
      entity_id: "region",
      title: "region",
      details: { parent },
    });
    await call("POST", "/layers/empty", {
      title: "Trees",
      teamId: planners.id,
      geometryType: "point",
      fields: [],
    });
    expect(await logged()).toEqual({
      action: "create",
      entity_type: "layer",
      entity_id: null,
      title: "Trees",
      details: { empty: true },
    });
  });
});

const NAMED_FILTER = { attr: "name", op: "eq", value: "A" };
