/**
 * The tables and functions of the job queue (Workhorse), in the schema `workhorse`:
 * installing and upgrading them, and who may use them. The only module that imports the
 * library for that; ./workhorse.ts calls its functions in SQL.
 */

import { QUEUES, type QueueSettings } from "@karta/job-types/tasks";
import { installSchema, migrateSchema, WORKHORSE_SCHEMA_VERSION } from "@stablemates/workhorse";
import type pg from "pg";
import type { Tasks } from "./tasks.js";
import { NAMESPACE } from "./workhorse.js";

/** More runs at once than any worker has: for a queue that only limits them by key. */
const NO_LIMIT = 1_000_000;

/**
 * Workhorse keeps its history in a table for each day, which its workers make and drop. That
 * takes the rights of the owner, so these two functions run with them, and no worker needs
 * to be one (rule 14). An upgrade that replaces one of them takes that away again.
 */
const OWNER_FUNCTIONS = [
  "create_history_day_v1(date)",
  "retire_history_partitions_v1(text, timestamptz, integer)",
] as const;
const OWNER_FUNCTION_NAMES = OWNER_FUNCTIONS.map((f) => f.slice(0, f.indexOf("(")));

/**
 * The first of those functions makes a temporary table, which PostgreSQL lets everyone do
 * until somebody takes that right from them, as our setup.sql does. Looked at before any
 * migration, so that the database still fits the version before.
 */
export async function checkTemporaryRight(client: pg.Client): Promise<void> {
  const { rows } = await client.query<{ allowed: boolean; command: string; database: string }>(
    `select has_database_privilege(current_database(), 'TEMPORARY') as allowed,
       format('GRANT TEMPORARY ON DATABASE %I TO %I', current_database(), current_user) as command,
       current_database() as database`,
  );
  const [found] = rows;
  if (!found || found.allowed) return;
  throw new Error(
    "The job queue needs a right that this database's owner has to give once. Nothing was changed yet. " +
      `Ask them to run: ${found.command}; ` +
      `With the bundled PostgreSQL: docker compose exec postgres psql -U postgres -d ${found.database} -c '${found.command}' ` +
      "With another one: run scripts/db-setup.sh again.",
  );
}

/**
 * Installs the queue or brings it to this version, and sets the rights and limits each time,
 * so that a start that was interrupted is made good by the next. As the migration role,
 * under the lock of setup.ts, and after our own migrations.
 */
export async function setupQueue(
  client: pg.Client,
  tasks: Tasks,
  log: (message: string) => void,
): Promise<void> {
  const before = await schemaVersion(client);
  // Each refuses what the other is for.
  if (before === undefined) await installSchema(client);
  else await migrateSchema(client);
  const after = await schemaVersion(client);
  if (after !== before) {
    log(
      before === undefined
        ? `Installed the job queue (version ${after}).`
        : `Upgraded the job queue from version ${before} to ${after}.`,
    );
  }
  await giveRights(client);
  await setLimits(client, tasks);
}

async function schemaVersion(client: pg.Client): Promise<number | undefined> {
  const { rows: found } = await client.query(
    "select from pg_namespace where nspname = 'workhorse'",
  );
  if (found.length === 0) return undefined;
  const { rows } = await client.query<{ version: number }>(
    "select version from workhorse.schema_version",
  );
  return rows[0]?.version;
}

/** All in one query, so in one transaction. */
async function giveRights(client: pg.Client): Promise<void> {
  const { rows } = await client.query<{ rolname: string }>(
    "select rolname from pg_roles where rolname in ('karta_app', 'karta_worker') order by 1",
  );
  const roles = rows.map((r) => r.rolname).join(", ");
  const functions = OWNER_FUNCTIONS.map((f) => `workhorse.${f}`);
  await client.query(
    [
      ...functions.flatMap((f) => [
        `alter function ${f} security definer set search_path = pg_catalog, pg_temp`,
        `revoke all on function ${f} from public`,
      ]),
      // Only to roles that exist (D-050): with one address for everything, its role owns all.
      ...(roles
        ? [
            ...functions.map((f) => `grant execute on function ${f} to ${roles}`),
            `grant usage on schema workhorse to ${roles}`,
            `grant select, insert, update, delete on all tables in schema workhorse to ${roles}`,
            `grant usage, select, update on all sequences in schema workhorse to ${roles}`,
          ]
        : []),
    ].join(";\n"),
  );
}

/** The limits of the queues, and the operator's new number for each budget that is there. */
async function setLimits(client: pg.Client, tasks: Tasks): Promise<void> {
  const policies = Object.entries(QUEUES).flatMap(
    ([queue, { atOnce, perKey }]: [string, QueueSettings]) =>
      atOnce === undefined && perKey === undefined
        ? []
        : [{ queue, maxActive: atOnce ?? NO_LIMIT, maxActivePerKey: perKey ?? null }],
  );
  await client.query("select count(*) from workhorse.sync_concurrency_policies_v1($1, $2::jsonb)", [
    NAMESPACE,
    JSON.stringify(policies),
  ]);
  const { rows } = await client.query<{ name: string; size: number }>(
    "select budget_name as name, max_active as size from workhorse.budget where namespace = $1",
    [NAMESPACE],
  );
  // `ingest:<person>` belongs to the task whose budget is `ingest:{person}`.
  const kind = (budget: string | undefined) => budget?.split(":")[0];
  const sizes = new Map(Object.values(tasks).map((t) => [kind(t.budget), t.budgetSize]));
  const changed = rows.flatMap(({ name, size }) => {
    const wanted = sizes.get(kind(name));
    return wanted === undefined || wanted === size ? [] : [{ name, maxActive: wanted }];
  });
  if (changed.length === 0) return;
  await client.query(
    "select count(*) from workhorse.sync_budgets_v1($1, $2::jsonb, p_prune => false)",
    [NAMESPACE, JSON.stringify(changed)],
  );
}

/**
 * What keeps the connected role, or one of ours, from using the queue; undefined when nothing
 * does. Any role may ask. Without the rights on the two functions of the owner the jobs would
 * go on, and nobody would notice that the history is never deleted.
 */
export async function queueProblem(client: pg.Client): Promise<string | undefined> {
  const { rows: schemas } = await client.query<{ usable: boolean }>(
    `select has_schema_privilege(oid, 'USAGE') as usable from pg_namespace
     where nspname = 'workhorse'`,
  );
  if (!schemas[0]) return "the job queue (the schema workhorse) is missing";
  if (!schemas[0].usable) return noRights(["the connected role"]);
  const { rows: versions } = await client.query<{ version: number }>(
    "select version from workhorse.schema_version",
  );
  // A later version is fine: within 1.x nothing that this one calls goes away.
  const version = versions[0]?.version ?? 0;
  if (version < WORKHORSE_SCHEMA_VERSION) {
    return `the job queue has version ${version}, not ${WORKHORSE_SCHEMA_VERSION}`;
  }
  const { rows } = await client.query<{ role: string }>(
    `select r.rolname as role from pg_roles r, pg_namespace n
     where n.nspname = 'workhorse' and r.rolname in (current_user, 'karta_app', 'karta_worker')
       and not (
         has_schema_privilege(r.oid, n.oid, 'USAGE')
         and (select bool_and(has_table_privilege(r.oid, c.oid, 'SELECT')
             and has_table_privilege(r.oid, c.oid, 'INSERT')
             and has_table_privilege(r.oid, c.oid, 'UPDATE')
             and has_table_privilege(r.oid, c.oid, 'DELETE'))
           from pg_class c
           where c.relnamespace = n.oid and c.relkind in ('r', 'p') and not c.relispartition)
         and (select count(*) = $2 from pg_proc p
           where p.pronamespace = n.oid and p.proname = any($1::text[])
             and has_function_privilege(r.oid, p.oid, 'EXECUTE')
             and (p.prosecdef or pg_has_role(r.oid, p.proowner, 'USAGE'))))
     order by 1`,
    [OWNER_FUNCTION_NAMES, OWNER_FUNCTION_NAMES.length],
  );
  return rows.length > 0 ? noRights(rows.map((r) => r.role)) : undefined;
}

const noRights = (roles: string[]) =>
  `${roles.join(" and ")} may not use the job queue (the schema workhorse), whose rights karta-app gives to karta_app and karta_worker each time it migrates`;
