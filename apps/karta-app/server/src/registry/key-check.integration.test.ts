/**
 * The key an admin names for a view is checked where no primary key vouches for it: a key
 * that repeats is refused at registration, and is a warning at refresh.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDb, type Db } from "../db/client.js";
import { setupDatabase } from "../db/setup.js";
import { ApiError } from "../errors.js";
import { createJobService } from "../jobs/service.js";
import { fakeQueue } from "../testing/fakes.js";
import { adminUrl, createTestDatabase, type TestDatabase } from "../testing/pg.js";
import { createLayerRegistry, type LayerRegistry } from "./layers.js";

const USER_TABLES = `
  create schema town;
  create table town.stops (id integer primary key, line text, code text, geom geometry(Point, 4326) not null);
  insert into town.stops values
    (1, 'a', 'x', ST_SetSRID(ST_MakePoint(10, 50), 4326)),
    (2, 'a', 'y', ST_SetSRID(ST_MakePoint(10.1, 50.1), 4326)),
    (3, 'b', null, ST_SetSRID(ST_MakePoint(10.2, 50.2), 4326));
  create view town.stops_view as select id, line, code, geom from town.stops;
  create view town.grows as select id, geom from town.stops;
  create materialized view town.stops_kept as select id, line, geom from town.stops;
  create view town."Odd ""view" as select id as "Key; drop", line as "Line col", geom from town.stops;
  create view town.slow as select id, geom from town.stops where pg_sleep(0.4) is not null;
  grant usage on schema town to karta_app;
  grant select on all tables in schema town to karta_app;
`;

describe.skipIf(!adminUrl)("the key of a view is checked (integration)", () => {
  let testDb: TestDatabase;
  let db: Db;
  let registry: LayerRegistry;
  let hasty: LayerRegistry;
  let before: string;

  /** The user's schema as the database describes it: rule 1 says it never changes. */
  const structure = async () =>
    JSON.stringify(
      (
        await testDb.query(
          "superuser",
          `select c.relname, c.relkind, c.relacl::text, c.relhastriggers,
                  (select count(*) from pg_index i where i.indrelid = c.oid) as indexes,
                  (select string_agg(a.attname || ':' || a.atttypid, ',' order by a.attnum)
                     from pg_attribute a where a.attrelid = c.oid and a.attnum > 0) as columns
           from pg_class c join pg_namespace n on n.oid = c.relnamespace
           where n.nspname = 'town' order by c.relname`,
        )
      ).rows,
    );

  beforeAll(async () => {
    testDb = await createTestDatabase();
    await setupDatabase({
      migrationDatabaseUrl: testDb.urlFor("karta_owner"),
      dataSchema: "karta_data",
    });
    await testDb.query("superuser", USER_TABLES);
    before = await structure();
    db = createDb(testDb.urlFor("karta_app"), "5s");
    const jobs = createJobService(db, fakeQueue());
    registry = createLayerRegistry(db, { dataSchema: "karta_data", jobs });
    hasty = createLayerRegistry(db, { dataSchema: "karta_data", jobs, keyCheckTimeoutMs: 50 });
  });
  afterAll(async () => {
    await db?.$client.end();
    await testDb?.drop();
  });

  const refused = (p: Promise<unknown>) =>
    p.then(
      () => {
        throw new Error("expected an ApiError");
      },
      (e: unknown) => {
        if (!(e instanceof ApiError)) throw e;
        return { status: e.status, code: e.code, message: e.message };
      },
    );

  it("refuses a key that repeats, or that a row lacks, and says in how many rows", async () => {
    const repeats = await refused(
      registry.registerTableChecked({ schema: "town", table: "stops_view", primaryKey: "line" }),
    );
    expect(repeats).toMatchObject({ status: 422, code: "key_not_unique" });
    expect(repeats.message).toMatch(/column line .*town\.stops_view.*1 of 3 rows? repeats a value/);
    expect(
      await refused(
        registry.registerTableChecked({ schema: "town", table: "stops_view", primaryKey: "code" }),
      ),
    ).toMatchObject({ code: "key_not_unique", message: expect.stringMatching(/1 of 3/) });
    expect(
      await refused(
        registry.registerTableChecked({ schema: "town", table: "stops_kept", primaryKey: "line" }),
      ),
    ).toMatchObject({ code: "key_not_unique" });
    // Nothing was registered.
    expect(await registry.list()).toEqual([]);
  });

  it("registers a view whose key is unique, and says so; a table's primary key needs no check", async () => {
    const view = await registry.registerTableChecked({
      schema: "town",
      table: "stops_view",
      primaryKey: "id",
    });
    expect(view.keyCheck).toBe("unique");
    expect(view.layer.primaryKey).toBe("id");
    const table = await registry.registerTableChecked({ schema: "town", table: "stops" });
    expect(table.keyCheck).toBeNull();
    expect((await registry.refresh(table.layer.id, null)).keyCheck).toBeNull();
  });

  it("quotes the names it reads", async () => {
    expect(
      await refused(
        registry.registerTableChecked({
          schema: "town",
          table: 'Odd "view',
          primaryKey: "Line col",
        }),
      ),
    ).toMatchObject({ code: "key_not_unique" });
    const odd = await registry.registerTableChecked({
      schema: "town",
      table: 'Odd "view',
      primaryKey: "Key; drop",
    });
    expect(odd.keyCheck).toBe("unique");
  });

  it("registers and says that it wasn't checked when counting takes too long", async () => {
    const slow = await hasty.registerTableChecked({
      schema: "town",
      table: "slow",
      primaryKey: "id",
    });
    expect(slow.keyCheck).toBe("not_checked");
    expect((await hasty.refresh(slow.layer.id, null)).keyCheck).toBe("not_checked");
    // The limit was the check's own: the pool's connections have theirs again.
    const { rows } = await db.execute<{ statement_timeout: string }>("show statement_timeout");
    expect(rows[0]?.statement_timeout).toBe("5s");
  });

  it("warns at refresh when the key repeats by then, and refreshes all the same", async () => {
    const { layer, keyCheck } = await registry.registerTableChecked({
      schema: "town",
      table: "grows",
      primaryKey: "id",
    });
    expect(keyCheck).toBe("unique");
    await testDb.query(
      "superuser",
      `create or replace view town.grows as
         select s.id, s.geom from town.stops s cross join generate_series(1, 2)`,
    );
    const refreshed = await registry.refresh(layer.id, null);
    expect(refreshed.keyCheck).toBe("repeats");
    expect(refreshed.layer.revision).toBe(layer.revision + 1);
    await testDb.query(
      "superuser",
      "create or replace view town.grows as select id, geom from town.stops",
    );
    expect((await registry.refresh(layer.id, null)).keyCheck).toBe("unique");
  });

  it("never changes the user's tables (rule 1)", async () => {
    expect(await structure()).toBe(before);
  });
});
