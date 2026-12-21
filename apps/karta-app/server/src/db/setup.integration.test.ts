import { readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { adminUrl, createTestDatabase, type TestDatabase } from "../testing/pg.js";
import { setupDatabase } from "./setup.js";

describe.skipIf(!adminUrl)("setupDatabase (integration)", () => {
  let db: TestDatabase;
  let noPostgis: TestDatabase;
  const asApp = (sql: string) => db.query("karta_app", sql);
  const asWorker = (sql: string) => db.query("karta_worker", sql);
  const asOwner = (sql: string) => db.query("karta_owner", sql);

  beforeAll(async () => {
    db = await createTestDatabase();
    noPostgis = await createTestDatabase({ postgis: false });
  });
  afterAll(async () => {
    await db?.drop();
    await noPostgis?.drop();
  });

  it("migrates and seeds once, even when two replicas start together", async () => {
    const options = { migrationDatabaseUrl: db.urlFor("karta_owner"), dataSchema: "karta_data" };
    await Promise.all([setupDatabase(options), setupDatabase(options)]);

    const migrations = await asOwner("select count(*)::int as n from karta.schema_migrations");
    const journal = JSON.parse(
      readFileSync(new URL("../../migrations/meta/_journal.json", import.meta.url), "utf8"),
    ) as { entries: unknown[] };
    expect(migrations.rows[0].n).toBe(journal.entries.length);
    const basemaps = await asApp("select name, is_default from karta.basemaps order by name");
    expect(basemaps.rows).toHaveLength(3);
    expect(basemaps.rows.filter((b) => b.is_default).map((b) => b.name)).toEqual([
      "OpenFreeMap Liberty",
    ]);
    const roles = await asApp("select name, is_admin from karta.roles order by name");
    expect(roles.rows).toEqual([
      { name: "Admin", is_admin: true },
      { name: "Viewer", is_admin: false },
    ]);
  });

  it("seeds only an empty table", async () => {
    await asApp("delete from karta.basemaps where name = 'OpenFreeMap Dark'");
    await asApp("delete from karta.roles where name = 'Viewer'");
    await setupDatabase({
      migrationDatabaseUrl: db.urlFor("karta_owner"),
      dataSchema: "karta_data",
    });
    expect((await asApp("select count(*)::int as n from karta.basemaps")).rows[0].n).toBe(2);
    expect((await asApp("select count(*)::int as n from karta.roles")).rows[0].n).toBe(1);
  });

  it("gives karta_app read/write on karta tables but no DDL and no migration journal", async () => {
    await expect(asApp("select count(*) from karta.layers")).resolves.toBeDefined();
    await expect(asApp("select count(*) from karta.sessions")).resolves.toBeDefined();
    await expect(asApp("create table karta.nope (id int)")).rejects.toThrow(/permission denied/);
    await expect(asApp("select * from karta.schema_migrations")).rejects.toThrow(
      /permission denied/,
    );
    await expect(asApp("create table karta_data.nope (id int)")).rejects.toThrow(
      /permission denied/,
    );
  });

  it("lets karta_worker write layers and styles, not delete them, and create tables only in karta_data", async () => {
    await expect(
      asWorker(
        "insert into karta.layers (slug, kind, source_type, title) values ('w', 'vector', 'upload', 'W')",
      ),
    ).resolves.toBeDefined();
    await expect(asWorker("delete from karta.layers")).rejects.toThrow(/permission denied/);
    await expect(asWorker("select * from karta.basemaps")).rejects.toThrow(/permission denied/);
    await expect(asWorker("select * from karta.accounts")).rejects.toThrow(/permission denied/);
    await expect(asWorker("create table karta_data.upload_1 (id int)")).resolves.toBeDefined();
    await expect(asWorker("create table karta.nope (id int)")).rejects.toThrow(/permission denied/);
  });

  it("creates a data schema with a configured name, owned by the migration role", async () => {
    await setupDatabase({
      migrationDatabaseUrl: db.urlFor("karta_owner"),
      dataSchema: "uploads_custom",
    });
    const { rows } = await asOwner(
      "select pg_get_userbyid(nspowner) as owner from pg_namespace where nspname = 'uploads_custom'",
    );
    expect(rows[0]?.owner).toBe("karta_owner");
    await expect(asWorker("create table uploads_custom.t (id int)")).resolves.toBeDefined();
  });

  it("fails with a clear message when PostGIS is missing", async () => {
    await expect(
      setupDatabase({
        migrationDatabaseUrl: noPostgis.urlFor("karta_owner"),
        dataSchema: "karta_data",
      }),
    ).rejects.toThrow(/PostGIS is not enabled in database "karta_test_.*CREATE EXTENSION postgis/);
  });
});
