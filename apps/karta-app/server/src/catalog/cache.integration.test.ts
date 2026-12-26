import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDb, type Db } from "../db/client.js";
import { setupDatabase } from "../db/setup.js";
import { adminUrl, createTestDatabase, type TestDatabase } from "../testing/pg.js";
import { CatalogCache, loadCatalog } from "./cache.js";

describe.skipIf(!adminUrl)("the catalog's own connection (integration, D-223)", () => {
  let testDb: TestDatabase;
  let db: Db;
  let cache: CatalogCache;
  const logs: string[] = [];

  beforeAll(async () => {
    testDb = await createTestDatabase();
    await setupDatabase({
      migrationDatabaseUrl: testDb.urlFor("karta_owner"),
      dataSchema: "karta_data",
    });
    db = createDb(testDb.urlFor("karta_app"), "5s", 1);
    cache = new CatalogCache({
      load: (own) => loadCatalog(own ?? db),
      listenUrl: testDb.urlFor("karta_app"),
      ttlMs: 60_000,
      log: (m) => logs.push(m),
    });
    await cache.start();
  });
  afterAll(async () => {
    await cache?.stop();
    await db?.$client.end();
    await testDb?.drop();
  });

  it("reads the catalog again while the pool's only connection waits for it", async () => {
    await testDb.query(
      "superuser",
      `insert into karta.basemaps (name, type, url, attribution, is_default)
       select 'New one', type, url || '?new', attribution, false from karta.basemaps limit 1`,
    );
    const names = await db.transaction(async () => {
      cache.invalidate();
      return (await cache.current()).basemaps.map((b) => b.name);
    });
    expect(names).toContain("New one");
    expect(logs).toEqual([]);
  }, 10_000);
});
