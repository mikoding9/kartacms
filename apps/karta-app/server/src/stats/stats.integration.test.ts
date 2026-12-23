import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDb, type Db } from "../db/client.js";
import * as schema from "../db/schema.js";
import { setupDatabase } from "../db/setup.js";
import { adminUrl, createTestDatabase, type TestDatabase } from "../testing/pg.js";
import { createStatsService } from "./service.js";

describe.skipIf(!adminUrl)("stats service (integration)", () => {
  let testDb: TestDatabase;
  let db: Db;

  beforeAll(async () => {
    testDb = await createTestDatabase({ postgis: true });
    await setupDatabase({
      migrationDatabaseUrl: testDb.urlFor("karta_owner"),
      dataSchema: "karta_data",
    });
    db = createDb(testDb.urlFor("karta_app"), "5s");
  });

  afterAll(async () => {
    await db?.$client.end();
    await testDb?.drop();
  });

  it("counts storage, running jobs and failures of the last day", async () => {
    const stats = createStatsService(db);
    const before = await stats.admin();
    const now = new Date();
    const old = new Date(now.getTime() - 3 * 24 * 60 * 60 * 1000);

    await db.insert(schema.uploads).values({
      storageKey: `uploads/${randomUUID()}/a.gpkg`,
      filename: "a.gpkg",
      size: 1000,
      contentType: "application/geopackage+sqlite3",
    });
    const id = randomUUID();
    await db.insert(schema.exports).values({
      id,
      format: "geojson",
      crs: "EPSG:4326",
      layerRevision: 1,
      storageKey: `exports/${id}/x.geojson`,
      filename: "x.geojson",
      sizeBytes: 250,
      expiresAt: new Date(now.getTime() + 60_000),
    });
    const job = (status: "running" | "failed", finishedAt: Date | null) => ({
      type: "noop",
      status,
      payload: {},
      finishedAt,
    });
    await db
      .insert(schema.jobs)
      .values([job("running", null), job("failed", now), job("failed", old)]);

    const after = await stats.admin(now);
    expect(after.storageBytes - before.storageBytes).toBe(1250);
    expect(after.jobs.running - before.jobs.running).toBe(1);
    expect(after.jobs.failed24h - before.jobs.failed24h).toBe(1);
    expect(after.users).toBe(before.users);
  });

  it("counts the styles of the given layers only", async () => {
    const stats = createStatsService(db);
    expect(await stats.styleCount([])).toBe(0);
    expect(await stats.styleCount([randomUUID()])).toBe(0);
  });
});
