/** For tests of an upgrade: a database as an older release left it. */
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import pg from "pg";
import type { TestDatabase } from "./pg.js";

const MIGRATIONS = fileURLToPath(new URL("../../migrations", import.meta.url));

/** Applies the first `count` migrations only, as an older release would have. */
export async function migrateTo(testDb: TestDatabase, count: number): Promise<void> {
  const folder = await mkdtemp(join(tmpdir(), "karta-migrations-"));
  const client = new pg.Client({ connectionString: testDb.urlFor("karta_owner") });
  try {
    await cp(MIGRATIONS, folder, { recursive: true });
    const file = join(folder, "meta/_journal.json");
    const journal = JSON.parse(await readFile(file, "utf8")) as { entries: unknown[] };
    await writeFile(file, JSON.stringify({ ...journal, entries: journal.entries.slice(0, count) }));
    await client.connect();
    await migrate(drizzle(client), {
      migrationsFolder: folder,
      migrationsSchema: "karta",
      migrationsTable: "schema_migrations",
    });
  } finally {
    await client.end();
    await rm(folder, { recursive: true, force: true });
  }
}
