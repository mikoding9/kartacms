/**
 * Runs the real setup against PostgreSQL in a throwaway database.
 * Needs KARTA_TEST_ADMIN_DATABASE_URL (a superuser, acting as the database
 * owner) and the roles from deploy/postgres/initdb with their passwords.
 * Skipped when that URL is not set.
 */
import { randomBytes } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { setupDatabase } from "./setup.js";

const adminUrl = process.env.KARTA_TEST_ADMIN_DATABASE_URL;
const suffix = randomBytes(4).toString("hex");
const dbName = `karta_test_${suffix}`;
const noPostgisDb = `karta_test_nopostgis_${suffix}`;

function urlFor(role: string, password: string | undefined, database: string): string {
  const url = new URL(adminUrl ?? "postgresql://localhost");
  url.username = role;
  url.password = password ?? "";
  url.pathname = `/${database}`;
  return url.toString();
}

const ownerUrl = urlFor("karta_owner", process.env.KARTA_OWNER_DB_PASSWORD, dbName);

async function asRole(role: string, password: string | undefined, sql: string) {
  const client = new pg.Client({ connectionString: urlFor(role, password, dbName) });
  await client.connect();
  try {
    return await client.query(sql);
  } finally {
    await client.end();
  }
}
const asApp = (sql: string) => asRole("karta_app", process.env.KARTA_APP_DB_PASSWORD, sql);
const asWorker = (sql: string) => asRole("karta_worker", process.env.KARTA_WORKER_DB_PASSWORD, sql);
const asOwner = (sql: string) => asRole("karta_owner", process.env.KARTA_OWNER_DB_PASSWORD, sql);

describe.skipIf(!adminUrl)("setupDatabase (integration)", () => {
  const admin = new pg.Client({ connectionString: adminUrl });

  beforeAll(async () => {
    await admin.connect();
    for (const name of [dbName, noPostgisDb]) {
      await admin.query(`create database ${name}`);
      await admin.query(
        `grant connect on database ${name} to karta_owner, karta_app, karta_worker`,
      );
      // The migration role creates kartaCMS's schemas itself here (no init script).
      await admin.query(`grant create on database ${name} to karta_owner`);
    }
    const target = new URL(adminUrl as string);
    target.pathname = `/${dbName}`;
    const withPostgis = new pg.Client({ connectionString: target.toString() });
    await withPostgis.connect();
    await withPostgis.query("create extension postgis");
    await withPostgis.end();
  });

  afterAll(async () => {
    for (const name of [dbName, noPostgisDb]) {
      await admin.query(`drop database if exists ${name} with (force)`);
    }
    await admin.end();
  });

  it("migrates and seeds once, even when two replicas start together", async () => {
    const options = { migrationDatabaseUrl: ownerUrl, dataSchema: "karta_data" };
    await Promise.all([setupDatabase(options), setupDatabase(options)]);

    const migrations = await asOwner("select count(*)::int as n from karta.schema_migrations");
    expect(migrations.rows[0].n).toBe(2);
    const basemaps = await asApp("select name, is_default from karta.basemaps order by name");
    expect(basemaps.rows).toHaveLength(3);
    expect(basemaps.rows.filter((b) => b.is_default).map((b) => b.name)).toEqual([
      "OpenFreeMap Liberty",
    ]);
  });

  it("seeds only an empty table", async () => {
    await asApp("delete from karta.basemaps where name = 'OpenFreeMap Dark'");
    await setupDatabase({ migrationDatabaseUrl: ownerUrl, dataSchema: "karta_data" });
    const { rows } = await asApp("select count(*)::int as n from karta.basemaps");
    expect(rows[0].n).toBe(2);
  });

  it("gives karta_app read/write on karta tables but no DDL and no migration journal", async () => {
    await expect(asApp("select count(*) from karta.layers")).resolves.toBeDefined();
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
    await expect(asWorker("create table karta_data.upload_1 (id int)")).resolves.toBeDefined();
    await expect(asWorker("create table karta.nope (id int)")).rejects.toThrow(/permission denied/);
  });

  it("creates a data schema with a configured name, owned by the migration role", async () => {
    await setupDatabase({ migrationDatabaseUrl: ownerUrl, dataSchema: "uploads_custom" });
    const { rows } = await asOwner(
      "select pg_get_userbyid(nspowner) as owner from pg_namespace where nspname = 'uploads_custom'",
    );
    expect(rows[0]?.owner).toBe("karta_owner");
    await expect(asWorker("create table uploads_custom.t (id int)")).resolves.toBeDefined();
  });

  it("fails with a clear message when PostGIS is missing", async () => {
    const url = urlFor("karta_owner", process.env.KARTA_OWNER_DB_PASSWORD, noPostgisDb);
    await expect(
      setupDatabase({ migrationDatabaseUrl: url, dataSchema: "karta_data" }),
    ).rejects.toThrow(
      /PostGIS is not enabled in database "karta_test_nopostgis_.*CREATE EXTENSION postgis/,
    );
  });
});
