/**
 * What a publisher may do with a layer their team manages (D-169, D-170),
 * through the whole /api: only admins remove a row rule, the public switch,
 * deleting, other layers' ids, and a right that is lost while a change waits.
 * auth/matrix.integration.test.ts has who may call which route.
 */
import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createDb, type Db } from "../db/client.js";
import { setupDatabase } from "../db/setup.js";
import { assertManages } from "../permissions/manage.js";
import { addUploadLayer, givePermission, TEST_APP_URL, testApi } from "../testing/api.js";
import { expectDocumented } from "../testing/openapi.js";
import { addPerson, addTeam, type TestTeam } from "../testing/people.js";
import { adminUrl, createTestDatabase, type TestDatabase } from "../testing/pg.js";

const WEST = { attr: "region", op: "eq", value: "West" };
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 7]);

describe.skipIf(!adminUrl)("a publisher and the layers they manage (integration)", () => {
  let testDb: TestDatabase;
  let db: Db;
  let api: ReturnType<typeof testApi>;
  let planners: TestTeam;
  let readers: TestTeam;
  let admin: string;
  let mia: string;
  let vic: string;
  /** Managed by Planners, made anew for each test. */
  let layer: { id: string; table: string };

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
    admin = (await addPerson(testDb, "Ada", "admin")).id;
    mia = (await addPerson(testDb, "Mia", "publisher", [planners])).id;
    vic = (await addPerson(testDb, "Vic", "viewer", [readers])).id;
    db = createDb(testDb.urlFor("karta_app"), "10s");
    api = testApi(db);
  });
  afterAll(async () => {
    await db?.$client.end();
    await testDb?.drop();
  });

  beforeEach(async () => {
    layer = await managed();
    // As every test expects to find them, whatever the last one changed.
    await sql("update karta.users set role = 'publisher', status = 'active' where id = $1", [mia]);
    await sql(
      "insert into karta.team_members (team_id, user_id) values ($1, $2) on conflict do nothing",
      [planners.id, mia],
    );
    await sql("update karta.teams set can_make_public = false");
  });

  async function managed(upload?: string) {
    const made = await addUploadLayer(testDb, { id: upload ?? null });
    await givePermission(testDb, planners.id, made.id, ["read", "manage"]);
    return made;
  }

  const ruleForReaders = (id = layer.id) => givePermission(testDb, readers.id, id, ["read"], WEST);

  async function call(method: string, path: string, body?: unknown, who = mia) {
    const png = body instanceof Uint8Array;
    const res = await api.app.request(`/api${path}`, {
      method,
      headers: {
        origin: TEST_APP_URL,
        "x-test-user": who,
        ...(body !== undefined ? { "content-type": png ? "image/png" : "application/json" } : {}),
      },
      ...(body !== undefined
        ? { body: png ? (body as Uint8Array<ArrayBuffer>) : JSON.stringify(body) }
        : {}),
    });
    const text = await res.text();
    // biome-ignore lint/suspicious/noExplicitAny: response bodies are checked field by field.
    const json: any = text ? JSON.parse(text) : undefined;
    return { status: res.status, body: json, said: `${res.status} ${json?.error ?? "ok"}` };
  }
  const said = async (...args: Parameters<typeof call>) => (await call(...args)).said;

  const layerRow = async (id = layer.id) =>
    (await sql("select * from karta.layers where id = $1", [id]))[0];
  const rules = async (id = layer.id) =>
    (
      await sql("select 1 from karta.permissions where layer_id = $1 and row_filter is not null", [
        id,
      ])
    ).length;

  describe("a row rule on the layer", () => {
    it("is never removed by a publisher, whatever the request allows", async () => {
      await ruleForReaders();
      await sql("update karta.teams set can_make_public = true where id = $1", [planners.id]);
      const drop = { dropRowRules: true };
      const before = await layerRow();
      for (const [method, path, body] of [
        ["PATCH", "", { mode: "cached", title: "Changed", ...drop }],
        ["PATCH", "", { mode: "cached" }],
        ["PATCH", "", { visibility: "public", title: "Changed", ...drop }],
        ["POST", "/publish", drop],
        ["POST", "/publish", {}],
        ["DELETE", "", undefined],
      ] as const) {
        const res = await call(method, `/layers/${layer.id}${path}`, body);
        expect(res.said, `${method} ${JSON.stringify(body)}`).toBe("403 row_rule_admin_only");
        expect(JSON.stringify(res.body)).not.toContain("Readers");
      }
      expect(await layerRow()).toEqual(before);
      expect(await rules()).toBe(1);
      expect(await sql("select 1 from karta.jobs where layer_id = $1", [layer.id])).toEqual([]);
    });

    it("leaves everything else to the publisher", async () => {
      await ruleForReaders();
      expect(await said("PATCH", `/layers/${layer.id}`, { title: "Roads", keywords: ["a"] })).toBe(
        "200 ok",
      );
      expect(await said("POST", `/layers/${layer.id}/refresh`, {})).toBe("200 ok");
      expect(await said("POST", `/layers/${layer.id}/styles`, { name: "Second" })).toBe("201 ok");
      expect(await rules()).toBe(1);
    });

    it("stops a refresh that would remove it, without naming the team", async () => {
      await ruleForReaders();
      await testDb.query(
        "karta_worker",
        `alter table karta_data.${layer.table} drop column region`,
      );
      for (const body of [{}, { allowDroppedColumns: true }]) {
        const res = await call("POST", `/layers/${layer.id}/refresh`, body);
        expect(res.said).toBe("403 row_rule_admin_only");
        expect(JSON.stringify(res.body)).not.toContain("Readers");
      }
      expect(await rules()).toBe(1);
      const asAdmin = await call("POST", `/layers/${layer.id}/refresh`, {}, admin);
      expect(asAdmin.status).toBe(409);
      expect(JSON.stringify(asAdmin.body)).toContain("Readers");
    });
  });

  describe("making it public (D-170)", () => {
    it("needs the switch on a team that manages this layer, both ways", async () => {
      const path = `/layers/${layer.id}`;
      expect(await said("PATCH", path, { visibility: "public" })).toBe("403 make_public_required");
      // The switch of a team that only reads the layer doesn't count.
      const press = await addTeam(testDb, `Press ${randomUUID()}`);
      await sql("update karta.teams set can_make_public = true where id = $1", [press.id]);
      await sql("insert into karta.team_members (team_id, user_id) values ($1, $2)", [
        press.id,
        mia,
      ]);
      await givePermission(testDb, press.id, layer.id, ["read"]);
      expect(await said("PATCH", path, { visibility: "public" })).toBe("403 make_public_required");

      await sql("update karta.teams set can_make_public = true where id = $1", [planners.id]);
      const made = await call("PATCH", path, { visibility: "public" });
      expect(made.said).toBe("200 ok");
      expect(made.body.layer).toMatchObject({ visibility: "public", canMakePublic: true });
      // Listed in the catalogue only by an admin (D-208).
      expect(made.body.layer).toMatchObject({ listed: false });
      expect(await said("PUT", `${path}/listing`, { listed: true })).toMatch(/^403 /);
      await sql("update karta.teams set can_make_public = false");
      expect(await said("PATCH", path, { visibility: "private" })).toBe("403 make_public_required");
      // Sent as it is, it is no change.
      expect(await said("PATCH", path, { visibility: "public", title: "Same" })).toBe("200 ok");
    });
  });

  describe("deleting", () => {
    it("is for layers made from an upload", async () => {
      await sql(`create schema if not exists city;
        create table city.pipes (id integer primary key, geom geometry(Point, 4326));
        grant usage on schema city to karta_app; grant select on city.pipes to karta_app;`);
      const table = await api.registry.registerTable({ schema: "city", table: "pipes" });
      await givePermission(testDb, planners.id, table.id, ["read", "manage"]);
      expect(await said("PATCH", `/layers/${table.id}`, { title: "Pipes" })).toBe("200 ok");
      expect(await said("DELETE", `/layers/${table.id}`)).toBe("409 not_uploaded");
      expect(await said("DELETE", `/layers/${table.id}`, undefined, admin)).toBe("200 ok");
    });

    it("is refused while someone else's map uses it, saying only how many", async () => {
      const map = async (owner: string | null, title: string) => {
        const [row] = await sql(
          "insert into karta.maps (slug, title, owner_id) values ($1, $2, $3) returning id",
          [randomUUID(), title, owner],
        );
        await sql("insert into karta.map_layers (map_id, layer_id, position) values ($1, $2, 0)", [
          row.id,
          layer.id,
        ]);
        return row.id as string;
      };
      await map(mia, "My own");
      const theirs = await map(vic, "Secret plan");
      const orphan = await map(null, "Nobody's");
      const res = await call("DELETE", `/layers/${layer.id}`);
      expect(res).toMatchObject({ said: "409 layer_in_use", body: { otherMaps: 2 } });
      expect(JSON.stringify(res.body)).not.toContain("Secret plan");
      await sql("delete from karta.maps where id = any($1)", [[theirs, orphan]]);
      expect(await said("DELETE", `/layers/${layer.id}`)).toBe("200 ok");
      const [job] = await sql(
        "select created_by from karta.jobs where type = 'drop_uploaded_table' and payload->>'table' = $1",
        [layer.table],
      );
      expect(job.created_by).toBe(mia);
    });

    it("keeps the layer when its file isn't theirs to delete", async () => {
      const [file] = await sql(
        `insert into karta.uploads (storage_key, filename, size, content_type, status)
         values ($1, 'a.gpkg', 1, '', 'uploaded') returning id`,
        [`uploads/${randomUUID()}/a.gpkg`],
      );
      const { id } = await managed(file.id);
      const res = await call("DELETE", `/layers/${id}?deleteUpload=${file.id}`);
      expect(res.status).toBeGreaterThanOrEqual(400);
      expect(await layerRow(id)).toBeDefined();
      expect(await sql("select 1 from karta.uploads where id = $1", [file.id])).toHaveLength(1);
    });
  });

  describe("other layers", () => {
    it("can't be reached by the id of a style", async () => {
      const other = await addUploadLayer(testDb);
      const [style] = await sql("select id, name from karta.styles where layer_id = $1", [
        other.id,
      ]);
      const path = `/layers/${layer.id}/styles/${style.id}`;
      expect(await said("PATCH", path, { name: "Taken" })).toBe("404 style_not_found");
      expect(await said("DELETE", path)).toBe("404 style_not_found");
      expect(await said("POST", `${path}/default`)).toBe("404 style_not_found");
      expect(
        await said("POST", `/layers/${layer.id}/styles`, { name: "Copy", copyFrom: style.id }),
      ).toBe("422 style_not_found");
      expect((await sql("select name from karta.styles where id = $1", [style.id]))[0]).toEqual({
        name: style.name,
      });
    });

    it("can't be pointed at through this one", async () => {
      const before = await layerRow();
      for (const body of [
        { sourceTable: "users", sourceSchema: "karta" },
        { currentBuildId: randomUUID() },
        { thumbnailId: randomUUID() },
        { defaultStyleId: randomUUID() },
        { uploadId: randomUUID() },
      ]) {
        expect(await said("PATCH", `/layers/${layer.id}`, body)).toBe("400 invalid_body");
      }
      expect(await layerRow()).toEqual(before);
      expect(await said("PATCH", `/layers/${layer.id}/remote`, { url: "https://a.example" })).toBe(
        "403 admin_required",
      );
    });
  });

  describe("what the layer's answers say", () => {
    it("names their own managing teams, all of them to an admin, and hides a file they can't open", async () => {
      const survey = await addTeam(testDb, `Survey ${randomUUID()}`);
      const [file] = await sql(
        `insert into karta.uploads (storage_key, filename, size, content_type, status)
         values ($1, 'a.gpkg', 1, '', 'uploaded') returning id`,
        [`uploads/${randomUUID()}/a.gpkg`],
      );
      const { id } = await managed(file.id);
      await givePermission(testDb, survey.id, id, ["read", "manage"]);
      const mine = await call("GET", `/layers/${id}`);
      expectDocumented("getLayer", 200, mine.body);
      expect(mine.body.layer).toMatchObject({
        canManage: true,
        canMakePublic: false,
        managedBy: [planners],
        uploadId: null,
      });
      const files = await call("GET", `/layers/${id}/files`);
      expect(JSON.stringify(files.body)).not.toContain(file.id);
      const all = (await call("GET", `/layers/${id}`, undefined, admin)).body.layer;
      expect(all).toMatchObject({ canManage: true, canMakePublic: true, uploadId: file.id });
      expect(all.managedBy.map((t: { id: string }) => t.id)).toEqual([planners.id, survey.id]);

      // The file of a team of theirs is theirs to open.
      await sql("update karta.uploads set team_id = $1 where id = $2", [planners.id, file.id]);
      expect((await call("GET", `/layers/${id}`)).body.layer.uploadId).toBe(file.id);
      // A reader is told nothing of it.
      await givePermission(testDb, readers.id, id, ["read"]);
      expect((await call("GET", `/layers/${id}`, undefined, vic)).body.layer).toMatchObject({
        canManage: false,
        canMakePublic: false,
        managedBy: [],
        uploadId: null,
      });
    });

    it("lists only the layers they read, managed ones marked", async () => {
      const hidden = await addUploadLayer(testDb);
      const { layers } = (await call("GET", "/layers")).body;
      const found = (id: string) => layers.find((l: { id: string }) => l.id === id);
      expect(found(layer.id)).toMatchObject({ canManage: true });
      expect(found(hidden.id)).toBeUndefined();
    });
  });

  describe("a right lost while the change waits", () => {
    /**
     * Holds the layer's row, sends the request (the guard lets it through),
     * waits until it blocks, then takes the right away and commits.
     */
    async function meanwhile(
      request: () => Promise<string>,
      change: (client: pg.Client) => Promise<unknown>,
    ): Promise<string> {
      const client = new pg.Client({ connectionString: testDb.urlFor("superuser") });
      await client.connect();
      try {
        await client.query("begin");
        await client.query("select 1 from karta.layers where id = $1 for update", [layer.id]);
        const answer = request();
        const deadline = Date.now() + 5000;
        for (;;) {
          const { rowCount } = await client.query(
            `select 1 from pg_stat_activity
             where datname = current_database() and usename = 'karta_app' and wait_event_type = 'Lock'`,
          );
          if (rowCount) break;
          if (Date.now() > deadline) throw new Error("the request never waited for the layer");
          await new Promise((r) => setTimeout(r, 10));
        }
        await change(client);
        await client.query("commit");
        return await answer;
      } finally {
        await client.end();
      }
    }

    const CHANGES: [string, string, unknown][] = [
      ["PATCH", "", { title: "Changed" }],
      ["DELETE", "", undefined],
      ["POST", "/refresh", {}],
      ["DELETE", "/cache", undefined],
      ["POST", "/publish", {}],
      ["POST", "/styles", { name: "Second" }],
      ["PUT", "/thumbnail", PNG],
    ];
    const LOSSES: [string, string, string][] = [
      ["their role", "update karta.users set role = 'editor' where id = $1", "403 manage_required"],
      [
        "their account",
        "update karta.users set status = 'disabled' where id = $1",
        "404 layer_not_found",
      ],
      ["the team", "delete from karta.team_members where user_id = $1", "404 layer_not_found"],
      [
        "the team's manage",
        "delete from karta.permissions where action = 'manage' and $1::uuid is not null",
        "403 manage_required",
      ],
    ];

    for (const [what, statement, expected] of LOSSES) {
      it(`refuses every change after losing ${what}`, async () => {
        for (const [method, path, body] of CHANGES) {
          layer = await managed();
          await sql("update karta.users set role = 'publisher', status = 'active' where id = $1", [
            mia,
          ]);
          await sql(
            "insert into karta.team_members (team_id, user_id) values ($1, $2) on conflict do nothing",
            [planners.id, mia],
          );
          const before = await layerRow();
          const got = await meanwhile(
            () => said(method, `/layers/${layer.id}${path}`, body),
            (client) => client.query(statement, [mia]),
          );
          expect(got, `${method} ${path}`).toBe(expected);
          expect(await layerRow()).toEqual(before);
          expect(await sql("select 1 from karta.jobs where layer_id = $1", [layer.id])).toEqual([]);
          expect(
            await sql("select 1 from karta.styles where layer_id = $1 and name = 'Second'", [
              layer.id,
            ]),
          ).toEqual([]);
        }
      });
    }

    it("refuses to drop a row rule that was added meanwhile", async () => {
      await sql("update karta.teams set can_make_public = true where id = $1", [planners.id]);
      for (const [method, path, body] of [
        ["PATCH", "", { mode: "cached", dropRowRules: true }],
        ["PATCH", "", { visibility: "public", dropRowRules: true }],
        ["POST", "/publish", { dropRowRules: true }],
        ["DELETE", "", undefined],
      ] as const) {
        layer = await managed();
        const got = await meanwhile(
          () => said(method, `/layers/${layer.id}${path}`, body),
          (client) =>
            client.query(
              `insert into karta.permissions (team_id, layer_id, action, row_filter)
               values ($1, $2, 'read', $3)`,
              [readers.id, layer.id, JSON.stringify(WEST)],
            ),
        );
        expect(got, `${method} ${JSON.stringify(body)}`).toBe("403 row_rule_admin_only");
        expect(await rules()).toBe(1);
      }
    });

    it("refuses to make it public when the team's switch goes off meanwhile", async () => {
      await sql("update karta.teams set can_make_public = true where id = $1", [planners.id]);
      const got = await meanwhile(
        () => said("PATCH", `/layers/${layer.id}`, { visibility: "public" }),
        (client) => client.query("update karta.teams set can_make_public = false"),
      );
      expect(got).toBe("403 make_public_required");
      expect((await layerRow()).visibility).toBe("private");
    });

    it("makes whoever takes the right away wait for a change that was first", async () => {
      const takers: [string, () => Promise<unknown>][] = [
        ["role", () => call("PATCH", `/users/${mia}`, { role: "viewer" }, admin)],
        ["team", () => call("DELETE", `/teams/${planners.id}/members/${mia}`, undefined, admin)],
        [
          "manage",
          () =>
            call(
              "PUT",
              `/layers/${layer.id}/permissions/${planners.id}`,
              { rowFilter: null, manage: false },
              admin,
            ),
        ],
        [
          "row rule",
          () =>
            call(
              "PUT",
              `/layers/${layer.id}/permissions/${readers.id}`,
              { rowFilter: WEST },
              admin,
            ),
        ],
        ["switch", () => call("PATCH", `/teams/${planners.id}`, { canMakePublic: true }, admin)],
      ];
      for (const [what, take] of takers) {
        let taken = false;
        let answer: Promise<unknown> | undefined;
        await db.transaction(async (tx) => {
          await assertManages(tx, { id: mia }, layer.id);
          answer = take().then((res) => {
            taken = true;
            return res;
          });
          await new Promise((r) => setTimeout(r, 200));
          expect(taken, what).toBe(false);
        });
        expect(await answer, what).toMatchObject({ said: expect.stringMatching(/^20\d ok$/) });
        await sql("update karta.users set role = 'publisher' where id = $1", [mia]);
        await sql(
          "insert into karta.team_members (team_id, user_id) values ($1, $2) on conflict do nothing",
          [planners.id, mia],
        );
        await sql("delete from karta.permissions where layer_id = $1", [layer.id]);
        await givePermission(testDb, planners.id, layer.id, ["read", "manage"]);
      }
    });
  });

  describe("the manage permission (D-169)", () => {
    const put = (body: object, team = planners.id) =>
      call("PUT", `/layers/${layer.id}/permissions/${team}`, body, admin);

    it("goes with the whole layer only", async () => {
      expect((await put({ rowFilter: WEST, manage: true })).said).toBe(
        "409 manage_needs_whole_read",
      );
      // Left as it was when absent, and taken away by a rule.
      const kept = await put({ rowFilter: null });
      expectDocumented("putLayerPermission", 200, kept.body);
      expect(kept.body.permission.manage).toBe(true);
      expect((await put({ rowFilter: WEST })).body.permission.manage).toBe(false);
      expect(await said("PATCH", `/layers/${layer.id}`, { title: "No" })).toBe(
        "403 manage_required",
      );
      // Not back by itself when the rule goes.
      expect((await put({ rowFilter: null })).body.permission.manage).toBe(false);
      expect((await put({ rowFilter: null, manage: true })).body.permission.manage).toBe(true);
      expect(await said("PATCH", `/layers/${layer.id}`, { title: "Yes" })).toBe("200 ok");
    });

    it("goes when the read does", async () => {
      expect(
        await said("DELETE", `/layers/${layer.id}/permissions/${planners.id}`, undefined, admin),
      ).toBe("204 ok");
      expect(await sql("select 1 from karta.permissions where layer_id = $1", [layer.id])).toEqual(
        [],
      );
    });

    it("gives an editor in the team no managing and no editing", async () => {
      await sql("update karta.users set role = 'editor' where id = $1", [mia]);
      expect(await said("PATCH", `/layers/${layer.id}`, { title: "No" })).toBe(
        "403 manage_required",
      );
      const { body } = await call("GET", `/layers/${layer.id}`);
      expect(body.layer).toMatchObject({ canManage: false, canEdit: false });
    });

    it("lets a publisher manage without editing features", async () => {
      const { body } = await call("GET", `/layers/${layer.id}`);
      expect(body.layer).toMatchObject({ canManage: true, canEdit: false });
      expect(
        await said("POST", `/layers/${layer.id}/items`, { properties: {}, geometry: null }),
      ).toBe("403 write_required");
    });
  });

  it("reprocesses a raster only while they manage it (D-103)", async () => {
    const [file] = await sql(
      `insert into karta.uploads (storage_key, filename, size, content_type, status)
       values ($1, 'aerial.tif', 1, '', 'uploaded') returning id`,
      [`uploads/${randomUUID()}/aerial.tif`],
    );
    const build = randomUUID();
    const [raster] = await sql(
      `with l as (select gen_random_uuid() as id),
         b as (insert into karta.builds (id, format, storage_key, size, min_zoom, max_zoom, tiles_key, tile_encoding)
           values ($1, 'cog', $2, 1, 0, 9, $3, 'image') returning id)
       insert into karta.layers (id, slug, kind, source_type, title, mode, upload_id, current_build_id, raster)
         select l.id, 'aerial', 'raster', 'upload', 'Aerial', 'published', $4, b.id,
           '{"inspection":{"bands":[{"index":1,"type":"Byte"},{"index":2,"type":"Byte"},{"index":3,"type":"Byte"}]}}'
         from l, b returning id`,
      [build, `builds/${build}.tif`, `builds/${build}.pmtiles`, file.id],
    );
    const settings = { settings: { kind: "imagery" } };
    const path = `/layers/${raster.id}/reprocess`;
    await givePermission(testDb, planners.id, raster.id, ["read"]);
    expect(await said("POST", path, settings)).toBe("403 manage_required");
    await givePermission(testDb, planners.id, raster.id, ["manage"]);
    expect(await said("POST", path, settings)).toBe("202 ok");
  });

  it("names what a job is about only to those who may see it (D-198)", async () => {
    const other = await addUploadLayer(testDb);
    await sql("update karta.layers set title = 'Parks' where id = $1", [layer.id]);
    await sql("update karta.layers set title = 'Secret' where id = $1", [other.id]);
    const file = async (name: string, by: string) =>
      (
        await sql(
          `insert into karta.uploads (filename, content_type, storage_key, size, status, uploaded_by)
           values ($1, 'application/geo+json', $2, 1, 'uploaded', $3) returning id`,
          [name, `uploads/${randomUUID()}`, by],
        )
      )[0].id;
    const job = async (by: string, layerId: string | null, uploadId: string | null) =>
      (
        await sql(
          `insert into karta.jobs (type, status, layer_id, upload_id, payload, created_by)
           values ('vector_ingest', 'failed', $1, $2, '{}', $3) returning id`,
          [layerId, uploadId, by],
        )
      )[0].id;
    const jobs = {
      managed: await job(admin, layer.id, await file("a.geojson", admin)),
      ownFile: await job(mia, null, await file("mine.geojson", mia)),
      lostLayer: await job(mia, other.id, null),
      othersFile: await job(mia, null, await file("theirs.geojson", admin)),
      nothing: await job(mia, null, null),
    };
    const subjects = async (who: string) => {
      const { body } = await call("GET", "/jobs?limit=200", undefined, who);
      const byId = new Map(
        body.jobs.map((j: { id: string; subject: string | null }) => [j.id, j.subject]),
      );
      return Object.values(jobs).map((id) => byId.get(id));
    };
    expect(await subjects(mia)).toEqual(["Parks", "mine.geojson", null, null, null]);
    expect(await subjects(admin)).toEqual([
      "Parks",
      "mine.geojson",
      "Secret",
      "theirs.geojson",
      null,
    ]);
    // One job names its layers, to who reads them.
    const layersOf = async (id: string, who: string) =>
      (await call("GET", `/jobs/${id}`, undefined, who)).body.layers;
    expect(await layersOf(jobs.managed, mia)).toEqual([
      { id: layer.id, slug: expect.any(String), title: "Parks" },
    ]);
    expect(await layersOf(jobs.lostLayer, mia)).toEqual([]);
    expect(await layersOf(jobs.lostLayer, admin)).toEqual([
      { id: other.id, slug: expect.any(String), title: "Secret" },
    ]);
    expect(await layersOf(jobs.nothing, admin)).toEqual([]);
    // Those it made come after its own, each once, and one that is gone is left out.
    await sql("update karta.jobs set result = $2 where id = $1", [
      jobs.managed,
      { layer_ids: [layer.id, other.id, randomUUID()] },
    ]);
    expect((await layersOf(jobs.managed, admin)).map((l: { title: string }) => l.title)).toEqual([
      "Parks",
      "Secret",
    ]);
    expect((await layersOf(jobs.managed, mia)).map((l: { title: string }) => l.title)).toEqual([
      "Parks",
    ]);
    // What came of their styles has titles too (D-282): only of the layers the person reads.
    const styles = [layer.id, other.id].map((id, at) => ({
      layer_id: id,
      title: ["Parks", "Secret"][at],
      copied: true,
      notes: ["labels"],
    }));
    await sql("update karta.jobs set result = $2 where id = $1", [
      jobs.managed,
      { layer_ids: [layer.id, other.id], styles },
    ]);
    const resultOf = async (who: string) =>
      (await call("GET", `/jobs/${jobs.managed}`, undefined, who)).body.job.result;
    expect((await resultOf(admin)).styles).toEqual(styles);
    expect((await resultOf(mia)).styles).toEqual([styles[0]]);
    // The list doesn't ask which layers they read, so it says nothing of styles.
    const listed = (await call("GET", "/jobs?limit=200", undefined, mia)).body.jobs;
    const inList = listed.find((j: { id: string }) => j.id === jobs.managed);
    expect(inList.result).toEqual({ layer_ids: [layer.id, other.id] });
    // Searching finds no name that isn't shown.
    const found = async (q: string, who: string) =>
      (await call("GET", `/jobs?q=${q}`, undefined, who)).body.jobs.map(
        (j: { id: string }) => j.id,
      );
    expect(await found("mine.geo", mia)).toEqual([jobs.ownFile]);
    expect(await found("secret", mia)).toEqual([]);
    expect(await found("secret", admin)).toEqual([jobs.lostLayer]);
  });

  it("names people only to those who see their names elsewhere (D-220)", async () => {
    const leaver = (await addPerson(testDb, "Leah", "publisher", [planners])).id;
    const made = async (by: string) =>
      (
        await sql(
          `insert into karta.jobs (type, status, layer_id, payload, result, created_by)
           values ('vector_ingest', 'succeeded', $1, '{}', $2, $3) returning id`,
          [layer.id, JSON.stringify({ layer_ids: [layer.id], tables: ["t"] }), by],
        )
      )[0].id;
    const [own, theirs, gone] = [await made(mia), await made(admin), await made(leaver)];
    await sql("delete from karta.users where id = $1", [leaver]);
    const starters = async (who: string) => {
      const { body } = await call("GET", "/jobs?limit=200", undefined, who);
      expectDocumented("listJobs", 200, body);
      return [own, theirs, gone].map(
        (id) => body.jobs.find((j: { id: string }) => j.id === id)?.createdBy,
      );
    };
    expect(await starters(mia)).toEqual([
      { id: mia, name: "Mia" },
      { id: admin, name: null },
      null,
    ]);
    expect(await starters(admin)).toEqual([
      { id: mia, name: "Mia" },
      { id: admin, name: "Ada" },
      null,
    ]);
    const one = (await call("GET", `/jobs/${theirs}`)).body.job;
    expect(one).toMatchObject({ createdBy: { id: admin, name: null }, layerIds: [layer.id] });
  });

  it("tells only a layer's managers which table it reads (D-220)", async () => {
    await givePermission(testDb, readers.id, layer.id, ["read"]);
    const names = ["sourceSchema", "sourceTable", "geometryColumn"];
    for (const who of [mia, admin, vic]) {
      const one = await call("GET", `/layers/${layer.id}`, undefined, who);
      expectDocumented("getLayer", 200, one.body);
      const all = await call("GET", "/layers", undefined, who);
      expectDocumented("listLayers", 200, all.body);
      const listed = all.body.layers.find((l: { id: string }) => l.id === layer.id);
      for (const found of [one.body.layer, listed]) {
        expect(found.effectiveFeatureId, who).toBe("karta_fid");
        // The tiles have it as the feature id: whoever filters a layer in a map needs its name.
        expect(found.primaryKey, who).toBe("karta_fid");
        for (const name of names) {
          if (who === vic) expect(found[name], name).toBeNull();
          else expect(found[name], name).toEqual(expect.any(String));
        }
      }
    }
  });

  it("streams the jobs of layers they manage, until they no longer do (D-145)", async () => {
    const other = await addUploadLayer(testDb);
    const event = (id: string, layerId: string, createdBy: string | null) =>
      api.events.publish({
        id,
        type: "tile_build",
        status: "running",
        progress: 0,
        createdBy,
        layerId,
        uploadId: null,
        finishedAt: null,
        routine: false,
      });
    const controller = new AbortController();
    const res = await api.app.request("/api/events", {
      headers: { "x-test-user": mia },
      signal: controller.signal,
    });
    const reader = res.body?.pipeThrough(new TextDecoderStream()).getReader();
    let text = "";
    const until = async (needle: string) => {
      while (!text.includes(needle)) {
        const part = await reader?.read();
        if (!part || part.done) throw new Error(`the stream ended before ${needle}: ${text}`);
        text += part.value;
      }
    };
    await until("retry:");
    event("of-another-layer", other.id, admin);
    event("of-a-managed-layer", layer.id, admin);
    await until("id: of-a-managed-layer");
    await sql("update karta.users set role = 'editor' where id = $1", [mia]);
    event("after-the-role", layer.id, admin);
    event("their-own", other.id, mia);
    await until("id: their-own");
    expect(text).not.toContain("of-another-layer");
    expect(text).not.toContain("after-the-role");
    await sql("update karta.users set status = 'disabled' where id = $1", [mia]);
    event("after-the-account", other.id, mia);
    await expect(until("after-the-account")).rejects.toThrow("the stream ended");
    controller.abort();
  });

  it("lets the worker give a team its new layer, and read no more of teams than their ids", async () => {
    const { id } = await addUploadLayer(testDb);
    await testDb.query(
      "karta_worker",
      `insert into karta.permissions (team_id, layer_id, action)
       select t.id, '${id}', 'manage' from karta.teams t where t.id = '${planners.id}'`,
    );
    await expect(testDb.query("karta_worker", "select name from karta.teams")).rejects.toThrow(
      /permission denied/,
    );
  });
});
