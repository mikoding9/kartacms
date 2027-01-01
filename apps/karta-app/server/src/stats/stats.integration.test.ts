import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDb, type Db } from "../db/client.js";
import * as schema from "../db/schema.js";
import { setupDatabase } from "../db/setup.js";
import { startingStyle } from "../registry/starting-styles.js";
import { adminUrl, createTestDatabase, type TestDatabase } from "../testing/pg.js";
import { createStatsService } from "./service.js";
import { storageUse } from "./storage.js";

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

  it("counts running jobs and failures of the last day, and what is stored", async () => {
    const stats = createStatsService(db);
    const before = await stats.admin();
    const stored = await storageUse(db);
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
    // What the dashboard's Storage card and the metrics read (D-263).
    const now_ = await storageUse(db);
    expect(now_.objects.uploads - stored.objects.uploads).toBe(1000);
    expect(now_.objects.exports - stored.objects.exports).toBe(250);
    expect(now_.counted.uploads - stored.counted.uploads).toBe(1000);
    expect(after.jobs.running - before.jobs.running).toBe(1);
    expect(after.jobs.failed24h - before.jobs.failed24h).toBe(1);
    expect(after.users).toBe(before.users);
  });

  it("counts the styles of the given layers only", async () => {
    const stats = createStatsService(db);
    expect(await stats.styleCount([])).toBe(0);
    expect(await stats.styleCount([randomUUID()])).toBe(0);
  });

  it("ticks each first step by what the person did themselves", async () => {
    const stats = createStatsService(db);
    const [me, other, third] = [randomUUID(), randomUUID(), randomUUID()];
    await db.insert(schema.users).values(
      [me, other, third].map((id) => ({
        id,
        name: "P",
        email: `${id}@example.test`,
        role: "publisher" as const,
      })),
    );
    const none = { data: false, style: false, map: false, share: false };
    const did = (actorId: string, action: string, entityType: string, entityId: string) =>
      db.insert(schema.auditEvents).values({
        actorId,
        action,
        entityType,
        entityId,
        method: "POST",
        route: "/api",
        status: 200,
      });
    const upload = (uploadedBy: string, more: Partial<typeof schema.uploads.$inferInsert>) =>
      db.insert(schema.uploads).values({
        storageKey: `uploads/${randomUUID()}/a.csv`,
        filename: "a.csv",
        size: 1,
        contentType: "text/csv",
        uploadedBy,
        ...more,
      });
    const newMap = async (ownerId: string) => {
      const id = randomUUID();
      await db.insert(schema.maps).values({ id, slug: id, title: "M", ownerId });
      return id;
    };
    const layerId = randomUUID();
    await db.insert(schema.layers).values({
      id: layerId,
      slug: layerId,
      title: "Roads",
      kind: "vector",
      sourceType: "postgis_table",
    });
    const styleId = randomUUID();
    await db.insert(schema.styles).values({ id: styleId, layerId, name: "Default", spec: [] });

    // What another person did, files that didn't load, and photos.
    await upload(other, { status: "done" });
    await upload(me, { status: "failed" });
    await upload(me, { status: "done", forAttachments: true });
    await did(other, "create", "layer", layerId);
    await did(other, "update", "style", styleId);
    const theirs = await newMap(other);
    await did(other, "create", "map", theirs);
    await did(other, "set_visibility", "map", theirs);
    await db.update(schema.maps).set({ visibility: "public" }).where(eq(schema.maps.id, theirs));
    expect(await stats.firstSteps(me)).toEqual(none);

    await upload(me, { status: "done" });
    expect(await stats.firstSteps(me)).toEqual({ ...none, data: true });

    // A copy has the styles of the map it was made from.
    const copy = await newMap(me);
    await did(me, "duplicate", "map", copy);
    await db
      .insert(schema.mapLayers)
      .values({ mapId: copy, layerId, position: 0, style: startingStyle("line") });
    expect(await stats.firstSteps(me)).toEqual({ ...none, data: true, map: true });
    await did(me, "update", "style", styleId);
    expect(await stats.firstSteps(me)).toMatchObject({ style: true, share: false });

    await did(me, "set_visibility", "map", copy);
    expect((await stats.firstSteps(me)).share).toBe(false);
    await db.update(schema.maps).set({ visibility: "public" }).where(eq(schema.maps.id, copy));
    expect(await stats.firstSteps(me)).toEqual({ data: true, style: true, map: true, share: true });

    // A third person: a layer from a table, a style of their own map, a map key.
    await did(third, "create", "layer", layerId);
    const keyed = await newMap(third);
    await did(third, "create", "map", keyed);
    await db
      .insert(schema.mapLayers)
      .values({ mapId: keyed, layerId, position: 0, style: startingStyle("line") });
    expect(await stats.firstSteps(third)).toEqual({
      data: true,
      style: true,
      map: true,
      share: false,
    });
    await db.insert(schema.apiKeys).values({
      name: "K",
      kind: "map",
      mapId: keyed,
      userId: third,
      prefix: randomUUID(),
      keyHash: randomUUID(),
    });
    expect((await stats.firstSteps(third)).share).toBe(true);
    expect(await stats.firstSteps(randomUUID())).toEqual(none);
  });
});
