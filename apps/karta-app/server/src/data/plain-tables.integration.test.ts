/**
 * Only plain tables of the data schema are served and changed (D-223): the
 * worker's role can make other things there, which would run with karta_app's
 * rights.
 */
import type { Hono } from "hono";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadCatalog } from "../catalog/cache.js";
import { createDb, type Db } from "../db/client.js";
import { setupDatabase } from "../db/setup.js";
import { addUploadLayer, testApi } from "../testing/api.js";
import { addPerson } from "../testing/people.js";
import { adminUrl, createTestDatabase, type TestDatabase } from "../testing/pg.js";

const GRANT = "grant select, insert, update, delete on $T to karta_app";
/** What the worker's role can make of its table $T; $O is another one, $F a function or type. */
const CHANGES = {
  "a view": `alter table $T rename to $o; create view $T as select * from $O; ${GRANT}`,
  "a trigger": `create function $F() returns trigger language plpgsql as 'begin return new; end';
    create trigger t before insert on $T for each row execute function $F()`,
  "a rule": "create rule r as on delete to $T do instead nothing",
  "a policy": "create policy p on $T using (true)",
  "row security": "alter table $T enable row level security",
  "a child": "create table $O () inherits ($T)",
  "a default": `create function $F() returns text language sql as 'select null::text';
    alter table $T alter column name set default $F()`,
  "a default of PostgreSQL's own that runs SQL":
    "alter table $T alter column name set default query_to_xml('select 1', true, true, '')::text",
  "a generated column":
    "create function $F(text) returns text immutable language sql as 'select $1'; alter table $T add g text generated always as ($F(name)) stored",
  "a check": "alter table $T add check (karta_fid > 0)",
  "an index on an expression": "create index on $T (lower(name))",
  "a type": "create domain $F as text; alter table $T alter column name type $F",
};

// biome-ignore lint/suspicious/noExplicitAny: response bodies are checked field by field.
const json = async (res: Response): Promise<any> => res.json();

describe.skipIf(!adminUrl)("plain tables (integration)", () => {
  let testDb: TestDatabase;
  let db: Db;
  let app: Hono;
  let admin: string;

  beforeAll(async () => {
    testDb = await createTestDatabase();
    await setupDatabase({
      migrationDatabaseUrl: testDb.urlFor("karta_owner"),
      dataSchema: "karta_data",
    });
    db = createDb(testDb.urlFor("karta_app"), "10s");
    ({ app } = testApi(db));
    admin = (await addPerson(testDb, "Ada", "admin")).id;
  }, 60_000);

  afterAll(async () => {
    await db?.$client.end();
    await testDb?.drop();
  });

  const change = (table: string, text: string) =>
    testDb.query(
      "karta_worker",
      text
        .replaceAll("$T", `karta_data.${table}`)
        .replaceAll("$O", `karta_data.${table}_o`)
        .replaceAll("$o", `${table}_o`)
        .replaceAll("$F", `karta_data.${table}_f`),
    );
  const call = (method: string, path: string, body?: unknown) =>
    app.request(`/api${path}`, {
      method,
      headers: {
        "x-test-user": admin,
        origin: "http://localhost:5173",
        ...(body ? { "content-type": "application/json" } : {}),
      },
      body: body ? JSON.stringify(body) : null,
    });
  const add = (id: string) =>
    call("POST", `/layers/${id}/items`, {
      properties: { name: "C" },
      geometry: { type: "Point", coordinates: [13, 52] },
    });

  it("serves and changes a layer as the worker makes it, constant defaults included", async () => {
    const { id, table } = await addUploadLayer(testDb);
    await change(
      table,
      `alter table $T alter column name set default 'x', add n integer default -5,
         add at timestamptz default now(), add d varchar(10) default 'short';
       create index on $T (name)`,
    );
    const logs: string[] = [];
    expect((await loadCatalog(db, (m) => logs.push(m))).layersById.has(id)).toBe(true);
    expect(logs).toEqual([]);
    expect((await add(id)).status).toBe(201);
    expect((await call("POST", `/layers/${id}/refresh`)).status).toBe(200);
    expect((await call("GET", `/layers/${id}/attributes/name/stats`)).status).toBe(200);
  });

  it.each(Object.entries(CHANGES))(
    "neither serves nor changes a layer with %s",
    async (_, text) => {
      const { id, table } = await addUploadLayer(testDb);
      await change(table, text);
      const logs: string[] = [];
      const catalog = await loadCatalog(db, (m) => logs.push(m));
      expect(catalog.layersById.has(id)).toBe(false);
      expect(logs.join()).toContain(id);

      const added = await add(id);
      expect(added.status).toBe(409);
      expect((await json(added)).error).toBe("not_editable");
      const refreshed = await call("POST", `/layers/${id}/refresh`);
      expect(refreshed.status).toBe(409);
      expect((await json(refreshed)).error).toBe("source_unreadable");
      expect((await call("GET", `/layers/${id}/attributes/name/stats`)).status).toBe(404);
      // The others are served as before.
      expect((await call("GET", "/layers")).status).toBe(200);
    },
  );

  it("asks this of the data schema only: a registered table is the owner's", async () => {
    await testDb.query(
      "superuser",
      `create table public.mine (id integer primary key, name text check (name <> ''),
         geom geometry(Point, 4326));
       grant select on public.mine to karta_app`,
    );
    const res = await call("POST", "/layers", { schema: "public", table: "mine" });
    expect(res.status).toBe(201);
    const { layer } = await json(res);
    expect((await loadCatalog(db)).layersById.has(layer.id)).toBe(true);
  });
});
