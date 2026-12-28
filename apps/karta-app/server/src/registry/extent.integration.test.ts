/**
 * The extent karta.describe_source gives (D-237): a small table's is read from its
 * rows, so a wrong point that was deleted doesn't keep the layer zoomed out; a large
 * table's comes from PostgreSQL's statistics, as counting it takes long.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDb, type Db } from "../db/client.js";
import { setupDatabase } from "../db/setup.js";
import { createJobService } from "../jobs/service.js";
import { fakeQueue } from "../testing/fakes.js";
import { adminUrl, createTestDatabase, type TestDatabase } from "../testing/pg.js";
import { createLayerRegistry, type LayerRegistry } from "./layers.js";

describe.skipIf(!adminUrl)("the extent of a layer", () => {
  let testDb: TestDatabase;
  let db: Db;
  let registry: LayerRegistry;

  beforeAll(async () => {
    testDb = await createTestDatabase();
    await setupDatabase({
      migrationDatabaseUrl: testDb.urlFor("karta_owner"),
      dataSchema: "karta_data",
    });
    // 64 MB is the limit: `wide` is over it, by text that doesn't compress.
    await testDb.query(
      "superuser",
      `create schema town;
       create table town.plants (id int primary key, geom geometry(Point, 4326));
       insert into town.plants
         select i, ST_SetSRID(ST_MakePoint(-4 + i / 100.0, 50 + i / 100.0), 4326)
         from generate_series(1, 500) i;
       create index on town.plants using gist (geom);
       create table town.wide (id int primary key, geom geometry(Point, 4326), note text);
       alter table town.wide alter column note set storage external;
       insert into town.wide
         select i, ST_SetSRID(ST_MakePoint(i, i), 4326), repeat(md5(i::text), 32 * 1024)
         from generate_series(1, 70) i;
       insert into town.plants values (0, ST_SetSRID(ST_MakePoint(-81.2, 19.3), 4326));
       insert into town.wide values (0, ST_SetSRID(ST_MakePoint(-80, -80), 4326), '');
       create index on town.wide using gist (geom);
       analyze town.plants;
       analyze town.wide;
       grant usage on schema town to karta_app;
       grant select on all tables in schema town to karta_app;`,
    );
    db = createDb(testDb.urlFor("karta_app"), "5s");
    registry = createLayerRegistry(db, {
      dataSchema: "karta_data",
      jobs: createJobService(db, fakeQueue()),
    });
  });
  afterAll(async () => {
    await db?.$client.end();
    await testDb?.drop();
  });

  it("is right again after a refresh, once a wrong point is gone", async () => {
    const layer = await registry.registerTable({ schema: "town", table: "plants" });
    expect(layer.extent?.[0]).toBeCloseTo(-81.2);
    await testDb.query("superuser", "delete from town.plants where id = 0");
    const { layer: fresh } = await registry.refresh(layer.id, null);
    [-3.99, 50.01, 1, 55].forEach((edge, i) => {
      expect(fresh.extent?.[i]).toBeCloseTo(edge, 3);
    });
  });

  it("of a large table still comes from the statistics", async () => {
    const layer = await registry.registerTable({ schema: "town", table: "wide" });
    await testDb.query("superuser", "delete from town.wide where id = 0");
    const { layer: fresh } = await registry.refresh(layer.id, null);
    // The deleted point, still: nobody read 70 MB for it.
    expect(fresh.extent?.[0]).toBeCloseTo(layer.extent?.[0] ?? 0, 3);
    expect(fresh.extent?.[0]).toBeLessThan(-79);
  });
});
