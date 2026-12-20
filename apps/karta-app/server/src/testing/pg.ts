/**
 * Throwaway databases for integration tests. Needs KARTA_TEST_ADMIN_DATABASE_URL
 * (a superuser, acting as the database owner) and the roles from
 * deploy/postgres/initdb with their passwords in the environment.
 */
import { randomBytes } from "node:crypto";
import pg from "pg";

export const adminUrl = process.env.KARTA_TEST_ADMIN_DATABASE_URL;

const passwords: Record<string, string | undefined> = {
  karta_owner: process.env.KARTA_OWNER_DB_PASSWORD,
  karta_app: process.env.KARTA_APP_DB_PASSWORD,
  karta_worker: process.env.KARTA_WORKER_DB_PASSWORD,
};

export function urlFor(role: string | undefined, database: string): string {
  const url = new URL(adminUrl ?? "postgresql://localhost");
  if (role) {
    url.username = role;
    url.password = passwords[role] ?? "";
  }
  url.pathname = `/${database}`;
  return url.toString();
}

export interface TestDatabase {
  name: string;
  urlFor(role: "karta_owner" | "karta_app" | "karta_worker"): string;
  query(role: "karta_owner" | "karta_app" | "karta_worker", sql: string): Promise<pg.QueryResult>;
  drop(): Promise<void>;
}

/** Creates a database prepared the way the init script prepares `karta`. */
export async function createTestDatabase(
  options: { postgis?: boolean } = {},
): Promise<TestDatabase> {
  const name = `karta_test_${randomBytes(4).toString("hex")}`;
  const admin = new pg.Client({ connectionString: adminUrl });
  await admin.connect();
  try {
    await admin.query(`create database ${name}`);
    await admin.query(`grant connect on database ${name} to karta_owner, karta_app, karta_worker`);
    await admin.query(`grant create on database ${name} to karta_owner`);
  } finally {
    await admin.end();
  }
  if (options.postgis ?? true) {
    const db = new pg.Client({ connectionString: urlFor(undefined, name) });
    await db.connect();
    await db.query("create extension postgis");
    await db.end();
  }
  return {
    name,
    urlFor: (role) => urlFor(role, name),
    async query(role, sql) {
      const client = new pg.Client({ connectionString: urlFor(role, name) });
      await client.connect();
      try {
        return await client.query(sql);
      } finally {
        await client.end();
      }
    },
    async drop() {
      const client = new pg.Client({ connectionString: adminUrl });
      await client.connect();
      await client.query(`drop database if exists ${name} with (force)`);
      await client.end();
    },
  };
}
