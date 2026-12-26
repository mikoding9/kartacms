import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDb, type Db } from "../db/client.js";
import { setupDatabase } from "../db/setup.js";
import { createJobService } from "../jobs/service.js";
import { createPermissionService } from "../permissions/service.js";
import { layerRoutes } from "../routes/layers.js";
import { asUser, testUser } from "../testing/as-user.js";
import { fakeQueue } from "../testing/fakes.js";
import { expectDocumented } from "../testing/openapi.js";
import { adminUrl, createTestDatabase, type TestDatabase } from "../testing/pg.js";
import { createLayerRegistry, type LayerRegistry } from "./layers.js";
import { tableSizes } from "./table-size.js";

/** The owner's tables: one analysed, one never, a view, and a partitioned one. */
const USER_TABLES = `
  create schema big;
  create table big.parcels (id integer primary key, name text, geom geometry(Polygon, 4326));
  insert into big.parcels
    select i, 'Parcel ' || i, ST_Buffer(ST_SetSRID(ST_MakePoint(i % 100, i / 100), 4326), 0.4)
    from generate_series(1, 3000) i;
  analyze big.parcels;
  create table big.fresh (id integer primary key, geom geometry(Point, 4326))
    with (autovacuum_enabled = false);
  insert into big.fresh select i, ST_SetSRID(ST_MakePoint(1, 1), 4326) from generate_series(1, 50) i;
  create view big.parcels_view as select id, name, geom from big.parcels;
  create table big.years (id integer, year integer, geom geometry(Point, 4326),
    primary key (id, year)) partition by list (year);
  create table big.years_2025 partition of big.years for values in (2025);
  create table big.years_2026 partition of big.years for values in (2026)
    with (autovacuum_enabled = false);
  insert into big.years
    select i, 2025, ST_SetSRID(ST_MakePoint(1, 1), 4326) from generate_series(1, 700) i;
  analyze big.years_2025;
  grant usage on schema big to karta_app;
  grant select on all tables in schema big to karta_app;
`;

describe.skipIf(!adminUrl)("the size of a layer's table (integration)", () => {
  let testDb: TestDatabase;
  let db: Db;
  let registry: LayerRegistry;
  let adminId: string;
  const ids: Record<string, string> = {};

  beforeAll(async () => {
    testDb = await createTestDatabase();
    await setupDatabase({
      migrationDatabaseUrl: testDb.urlFor("karta_owner"),
      dataSchema: "karta_data",
    });
    await testDb.query("superuser", USER_TABLES);
    db = createDb(testDb.urlFor("karta_app"), "5s");
    registry = createLayerRegistry(db, {
      dataSchema: "karta_data",
      jobs: createJobService(db, fakeQueue()),
    });
    for (const [table, primaryKey] of [
      ["parcels", undefined],
      ["fresh", undefined],
      ["parcels_view", "id"],
    ] as const) {
      const layer = await registry.registerTable({
        schema: "big",
        table,
        ...(primaryKey ? { primaryKey } : {}),
      });
      ids[table] = layer.id;
    }
    const { rows } = await testDb.query(
      "superuser",
      `insert into karta.users (name, email, role)
       values ('Ada', 'ada@example.test', 'admin') returning id`,
    );
    adminId = rows[0].id;
  });
  afterAll(async () => {
    await db?.$client.end();
    await testDb?.drop();
  });

  const layerOf = (id: string, table: string) => ({
    id,
    kind: "vector" as const,
    sourceType: "postgis_table" as const,
    sourceSchema: "big",
    sourceTable: table,
  });

  it("reads the planner's figures, and knows nothing of a table never analysed or a view", async () => {
    const layers = await registry.list();
    const sizes = await registry.tableSizes(layers);
    const parcels = sizes.get(ids.parcels ?? "");
    expect(parcels?.features).toBe(3000);
    // Whole pages of 8 kB, and 3,000 polygons of 33 corners take more than a few.
    expect(parcels?.bytes).toBeGreaterThan(500_000);
    expect((parcels?.bytes ?? 0) % 8192).toBe(0);
    expect(sizes.has(ids.fresh ?? "")).toBe(false);
    expect(sizes.has(ids.parcels_view ?? "")).toBe(false);
  });

  it("adds up the partitions of a partitioned table, and skips a table that is gone", async () => {
    const sizes = await tableSizes(db, [
      layerOf("00000000-0000-4000-8000-000000000001", "years"),
      layerOf("00000000-0000-4000-8000-000000000002", "no_such_table"),
      { ...layerOf("00000000-0000-4000-8000-000000000003", "parcels"), kind: "raster" },
      { ...layerOf("00000000-0000-4000-8000-000000000004", "parcels"), sourceType: "remote" },
    ]);
    expect([...sizes.keys()]).toEqual(["00000000-0000-4000-8000-000000000001"]);
    expect(sizes.get("00000000-0000-4000-8000-000000000001")?.features).toBe(700);
    expect(await tableSizes(db, [])).toEqual(new Map());
  });

  it("gives the layer its size, and says a row rule only to who manages it", async () => {
    const permissions = createPermissionService(db);
    const admin = asUser(testUser({ id: adminId }), layerRoutes(registry, permissions));
    const id = ids.parcels ?? "";

    const one = await admin(`/layers/${id}`);
    expectDocumented("getLayer", 200, one.body);
    expect(one.body).toMatchObject({
      layer: { dataSize: { features: 3000 }, hasRowRules: false },
    });
    const list = await admin("/layers");
    expectDocumented("listLayers", 200, list.body);
    const listed = (list.body as { layers: { id: string; dataSize: unknown }[] }).layers;
    expect(listed.find((l) => l.id === id)?.dataSize).toEqual(
      (one.body as { layer: { dataSize: unknown } }).layer.dataSize,
    );
    expect(listed.find((l) => l.id === ids.fresh)?.dataSize).toBeNull();

    // A team that reads only some rows, and one that reads the whole layer.
    const { rows } = await testDb.query(
      "superuser",
      `with t as (
         insert into karta.teams (name) values ('North'), ('Everything') returning id, name
       ), u as (
         insert into karta.users (name, email, role) values
           ('Nia', 'nia@example.test', 'viewer'), ('Eve', 'eve@example.test', 'viewer')
         returning id, name
       ), m as (
         insert into karta.team_members (team_id, user_id)
         select t.id, u.id from t join u
           on (t.name, u.name) in (('North', 'Nia'), ('Everything', 'Eve'))
       )
       select t.id as team, t.name as team_name, u.id as "user" from t join u
         on (t.name, u.name) in (('North', 'Nia'), ('Everything', 'Eve'))`,
    );
    const north = rows.find((r) => r.team_name === "North");
    const everything = rows.find((r) => r.team_name === "Everything");
    await permissions.put(id, north.team, { attr: "name", op: "eq", value: "Parcel 1" });
    await permissions.put(id, everything.team, null);

    expect(await registry.rowRuled([id, ids.fresh ?? ""])).toEqual(new Set([id]));
    expect(await registry.rowRuled([])).toEqual(new Set());
    expect((await admin(`/layers/${id}`)).body).toMatchObject({ layer: { hasRowRules: true } });

    const reader = (userId: string, team: { team: string; team_name: string }) =>
      asUser(
        testUser({
          id: userId,
          role: "viewer",
          teams: [{ id: team.team, name: team.team_name }],
        }),
        layerRoutes(registry, permissions),
      );
    // Whole-layer readers learn the size, never of other teams' rules.
    const whole = await reader(everything.user, everything)(`/layers/${id}`);
    expectDocumented("getLayer", 200, whole.body);
    expect(whole.body).toMatchObject({
      layer: { access: "whole", dataSize: { features: 3000 }, hasRowRules: false },
    });
    // Under a row rule the size, like the extent, would tell of rows they can't read (D-113).
    const some = await reader(north.user, north)(`/layers/${id}`);
    expect(some.body).toMatchObject({
      layer: { access: "rows", dataSize: null, hasRowRules: false },
    });
  });
});
