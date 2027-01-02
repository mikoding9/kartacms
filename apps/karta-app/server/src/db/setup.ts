import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { sql } from "drizzle-orm";
import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import pg from "pg";
import { z } from "zod";
import { type Tasks, tasksWith } from "../jobs/tasks.js";
import { checkTemporaryRight, setupQueue } from "../jobs/workhorse-schema.js";
import * as schema from "./schema.js";

// Resolved from src/db or dist/db alike: both sit two levels below the package.
const MIGRATIONS_DIR = fileURLToPath(new URL("../../migrations", import.meta.url));
const DEFAULT_SEED_FILE = fileURLToPath(new URL("../../seed/basemaps.json", import.meta.url));

/** Key of the advisory lock held while migrating and seeding. Any fixed bigint. */
export const SETUP_LOCK_KEY = "7461870134";
const LOCK_RETRY_MS = 1_000;

export interface SetupOptions {
  /** Connection for migrations: the karta_owner role in the Compose setup. */
  migrationDatabaseUrl: string;
  dataSchema: string;
  /** How the tasks run: the job queue keeps their limits. */
  tasks?: Tasks | undefined;
  basemapSeedFile?: string | undefined;
  log?: (message: string) => void;
}

/** How many migrations the database has applied; 0 before the first. */
async function appliedMigrations(client: pg.Client): Promise<number> {
  const exists = await client.query<{ t: string | null }>(
    "select to_regclass('karta.schema_migrations')::text as t",
  );
  if (!exists.rows[0]?.t) return 0;
  const result = await client.query<{ n: string }>(
    "select count(*) as n from karta.schema_migrations",
  );
  return Number(result.rows[0]?.n ?? 0);
}

/**
 * Prepares the database before karta-app serves anything: checks of what only the
 * database's owner can give, migrations, the job queue, the karta_data schema, and the
 * basemap seed. Everything after the checks runs under one advisory lock, so replicas
 * starting together take turns and the later ones find nothing left to do.
 */
export async function setupDatabase(options: SetupOptions): Promise<void> {
  const log = options.log ?? (() => {});
  const client = new pg.Client({
    connectionString: options.migrationDatabaseUrl,
    application_name: "karta-app migrations",
  });
  await client.connect();
  try {
    await checkPostgis(client);
    await checkTemporaryRight(client);
    await lockSetup(client, log);
    try {
      const db = drizzle(client, { schema, casing: "snake_case" });
      const before = await appliedMigrations(client);
      await migrate(db, {
        migrationsFolder: MIGRATIONS_DIR,
        migrationsSchema: "karta",
        migrationsTable: "schema_migrations",
      });
      const after = await appliedMigrations(client);
      // An operator watches this line during an upgrade (docs/operations.md).
      log(
        after > before
          ? `Applied ${after - before} migration${after - before === 1 ? "" : "s"} (${after} in all).`
          : `Migrations are up to date (${after}).`,
      );
      await setupQueue(client, options.tasks ?? tasksWith({}), log);
      await ensureDataSchema(client, options.dataSchema);
      const seeded = await seedBasemaps(db, options.basemapSeedFile ?? DEFAULT_SEED_FILE);
      if (seeded > 0) log(`Seeded ${seeded} basemaps.`);
    } finally {
      await client.query("select pg_advisory_unlock($1)", [SETUP_LOCK_KEY]);
    }
  } finally {
    await client.end();
  }
}

/**
 * Asks for the lock again and again instead of waiting in PostgreSQL: a statement that waits
 * holds a snapshot, and an upgrade of the job queue that builds an index without blocking
 * waits for all of those, so the two replicas would stop each other.
 */
async function lockSetup(client: pg.Client, log: (message: string) => void): Promise<void> {
  for (let logged = false; ; logged = true) {
    const { rows } = await client.query<{ locked: boolean }>(
      "select pg_try_advisory_lock($1) as locked",
      [SETUP_LOCK_KEY],
    );
    if (rows[0]?.locked) return;
    if (!logged) log("Waiting for another karta-app that prepares the database.");
    await new Promise((resolve) => setTimeout(resolve, LOCK_RETRY_MS));
  }
}

/** kartaCMS never creates the extension itself: that needs rights it does not have (D-047). */
async function checkPostgis(client: pg.Client): Promise<void> {
  const { rows } = await client.query<{ extversion: string }>(
    "select extversion from pg_extension where extname = 'postgis'",
  );
  if (rows.length === 0) {
    const { rows: db } = await client.query<{ name: string }>("select current_database() as name");
    throw new Error(
      `PostGIS is not enabled in database "${db[0]?.name}". ` +
        "Ask the database owner to run: CREATE EXTENSION postgis;",
    );
  }
}

/**
 * Creates the schema for uploaded datasets (D-048) and grants the runtime
 * roles their rights on it, if those roles exist (D-050). Its name is
 * configurable, which is why this is code and not a migration.
 */
async function ensureDataSchema(client: pg.Client, name: string): Promise<void> {
  const ident = client.escapeIdentifier(name);
  await client.query(`create schema if not exists ${ident}`);
  const { rows } = await client.query<{ is_owner: boolean }>(
    "select pg_get_userbyid(nspowner) = current_user as is_owner from pg_namespace where nspname = $1",
    [name],
  );
  // Grants need ownership; a schema prepared by someone else keeps their grants.
  if (!rows[0]?.is_owner) return;
  const { rows: roles } = await client.query<{ rolname: string }>(
    "select rolname from pg_roles where rolname in ('karta_app', 'karta_worker')",
  );
  const present = new Set(roles.map((r) => r.rolname));
  if (present.has("karta_app")) await client.query(`grant usage on schema ${ident} to karta_app`);
  if (present.has("karta_worker")) {
    await client.query(`grant usage, create on schema ${ident} to karta_worker`);
  }
}

const SeedFile = z
  .array(
    z.object({
      name: z.string().min(1),
      type: z.enum(["vector_style", "raster_tiles"]),
      url: z.string().refine((v) => URL.canParse(v), { message: "must be a URL" }),
      attribution: z.string().optional(),
      isDefault: z.boolean().default(false),
    }),
  )
  .min(1)
  .refine((list) => list.filter((b) => b.isDefault).length === 1, {
    message: "exactly one basemap must have isDefault: true",
  });

/** Seeds basemaps only when the table is empty (D-046). Returns how many were inserted. */
async function seedBasemaps(db: NodePgDatabase<typeof schema>, file: string): Promise<number> {
  const [{ count } = { count: 0 }] = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(schema.basemaps);
  if (count > 0) return 0;

  const parsed = SeedFile.safeParse(JSON.parse(await readFile(file, "utf8")));
  if (!parsed.success) {
    throw new Error(`Invalid basemap seed file ${file}:\n${z.prettifyError(parsed.error)}`);
  }
  await db.transaction(async (tx) => {
    await tx.insert(schema.basemaps).values(
      parsed.data.map((b) => ({
        name: b.name,
        type: b.type,
        url: b.url,
        attribution: b.attribution ?? null,
        isDefault: b.isDefault,
      })),
    );
  });
  return parsed.data.length;
}
