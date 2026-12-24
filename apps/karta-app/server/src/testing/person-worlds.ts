/**
 * For the tests of deleting a person with their data (D-197): people, teams,
 * layers, files and maps written straight to the database, a stand-in for what
 * the worker does, and a database that fails, dies or lets something else
 * happen at a chosen statement.
 */
import { randomUUID } from "node:crypto";
import pg from "pg";
import type { CurrentUser } from "../auth/guard.js";
import { createDb, type Db } from "../db/client.js";
import { setupDatabase } from "../db/setup.js";
import { addUploadLayer, givePermission, TEST_APP_URL, testApi } from "./api.js";
import { addPerson, addTeam, type TestTeam } from "./people.js";
import { createTestDatabase, type TestDatabase } from "./pg.js";

export type Actions = Parameters<typeof givePermission>[3];
export const MANAGE: Actions = ["read", "export", "write", "manage"];

/** What happens at the statements of the app's database, in the order they are sent. */
export interface Statements {
  /** Statements seen since `reset`. */
  count: number;
  /** Called before (or `after`) each one is sent; an error is the database's answer. */
  before: ((text: string, n: number) => Promise<void> | void) | undefined;
  after: ((text: string, n: number) => Promise<void> | void) | undefined;
  reset(): void;
}

function watch(db: Db): Statements {
  const statements: Statements = {
    count: 0,
    before: undefined,
    after: undefined,
    reset() {
      statements.count = 0;
      statements.before = undefined;
      statements.after = undefined;
    },
  };
  db.$client.on("connect", (client) => {
    const query = client.query.bind(client) as (...args: unknown[]) => Promise<pg.QueryResult>;
    client.query = ((...args: unknown[]) => {
      const last = args.at(-1);
      const callback = typeof last === "function" ? (args.pop() as Callback) : undefined;
      const config = args[0] as string | { text: string };
      const text = typeof config === "string" ? config : config.text;
      const n = ++statements.count;
      const work = async () => {
        try {
          await statements.before?.(text, n);
        } catch (e) {
          // Drizzle never gives a connection back whose `begin` failed: end it, as a broken one is.
          if (/^begin/i.test(text)) client.release(true);
          throw e;
        }
        const result = await query(...args);
        await statements.after?.(text, n);
        return result;
      };
      if (!callback) return work();
      work().then(
        (result) => callback(undefined, result),
        (error: Error) => callback(error),
      );
      return undefined;
    }) as unknown as typeof client.query;
  });
  return statements;
}
type Callback = (error: Error | undefined, result?: pg.QueryResult) => void;

export interface Bench {
  testDb: TestDatabase;
  db: Db;
  api: ReturnType<typeof testApi>;
  statements: Statements;
  admin: CurrentUser;
  /** As the database's owner, on a pool of its own. */
  // biome-ignore lint/suspicious/noExplicitAny: rows of any query.
  sql(text: string, params?: unknown[]): Promise<any[]>;
  close(): Promise<void>;
}

export async function openBench(options: { deletionBudgetMs?: number } = {}): Promise<Bench> {
  const own = await createTestDatabase();
  const pool = new pg.Pool({ connectionString: own.urlFor("superuser"), max: 3 });
  pool.on("error", () => {});
  const worker = new pg.Pool({ connectionString: own.urlFor("karta_worker"), max: 2 });
  worker.on("error", () => {});
  // A pool for each role: thousands of small statements.
  const testDb: TestDatabase = {
    ...own,
    query: (role, text, params) =>
      role === "superuser"
        ? pool.query(text, params)
        : role === "karta_worker"
          ? worker.query(text, params)
          : own.query(role, text, params),
  };
  await setupDatabase({
    migrationDatabaseUrl: own.urlFor("karta_owner"),
    dataSchema: "karta_data",
  });
  await pool.query(`create schema city; grant usage on schema city to karta_app;
    alter default privileges in schema city grant select on tables to karta_app;`);
  const db = createDb(own.urlFor("karta_app"), "10s");
  const statements = watch(db);
  return {
    testDb,
    db,
    api: testApi(db, options),
    statements,
    admin: await addPerson(testDb, `Ada${randomUUID()}`, "admin"),
    sql: async (text, params) => (await pool.query(text, params)).rows,
    async close() {
      statements.reset();
      await db.$client.end();
      await pool.end();
      await worker.end();
      await own.drop();
    },
  };
}

export async function addPersonWithTeam(bench: Bench, name: string) {
  const label = `${name}${randomUUID().slice(0, 8)}`;
  const team = await addTeam(bench.testDb, `Team of ${label}`);
  const user = await addPerson(bench.testDb, label, "publisher", [team]);
  await bench.sql("update karta.teams set personal = true, personal_user_id = $1 where id = $2", [
    user.id,
    team.id,
  ]);
  return { user, team };
}

export interface AddedFile {
  id: string;
  key: string;
}

export async function addFile(
  bench: Bench,
  file: {
    team: string | null;
    by: string | null;
    status?: string;
    multipart?: boolean;
    scheduleLayer?: string;
  },
): Promise<AddedFile> {
  const id = randomUUID();
  const key = `uploads/${id}/points.geojson`;
  const status = file.status ?? "done";
  const multipart = file.multipart
    ? await bench.api.storage.createMultipartUpload(key, { contentType: "x" })
    : null;
  await bench.sql(
    `insert into karta.uploads (id, storage_key, filename, size, content_type, status,
       uploaded_by, team_id, multipart_upload_id, part_size, schedule_layer_id)
     values ($1::uuid, $2, $1::text || '.geojson', 10, 'application/geo+json', $3::karta.upload_status,
       $4, $5, $6, $7, $8)`,
    [id, key, status, file.by, file.team, multipart, multipart && 5, file.scheduleLayer ?? null],
  );
  if (status !== "aborted" && !multipart) bench.api.storage.objects.set(key, 10);
  return { id, key };
}

export interface AddedLayer {
  id: string;
  table: string;
  file: AddedFile | null;
}

/** An uploaded layer with its table, managed by these teams. */
export async function addLayer(
  bench: Bench,
  options: { file?: AddedFile | null; managers?: string[]; readers?: string[] } = {},
): Promise<AddedLayer> {
  const made = await addUploadLayer(bench.testDb, { id: options.file?.id ?? null });
  for (const team of options.managers ?? [])
    await givePermission(bench.testDb, team, made.id, MANAGE);
  for (const team of options.readers ?? [])
    await givePermission(bench.testDb, team, made.id, ["read"]);
  return { ...made, file: options.file ?? null };
}

/** A registered table with one row, which is never Karta's to touch. */
export async function addRegistered(bench: Bench, managers: string[]): Promise<AddedLayer> {
  const table = `pipes_${randomUUID().slice(0, 8)}`;
  await bench.sql(`create table city.${table}
      (id integer primary key, name text, geom geometry(Point, 4326));
    insert into city.${table} values (1, 'A', 'SRID=4326;POINT(13.4 52.5)')`);
  const { id } = await bench.api.registry.registerTable({ schema: "city", table });
  for (const team of managers) await givePermission(bench.testDb, team, id, MANAGE);
  return { id, table, file: null };
}

export async function addMap(bench: Bench, owner: string | null, layers: string[]) {
  const name = `map-${randomUUID()}`;
  const [{ id }] = await bench.sql(
    "insert into karta.maps (slug, title, owner_id) values ($1, $1, $2) returning id",
    [name, owner],
  );
  for (const layer of layers) await addToMap(bench, id, layer);
  return id as string;
}

export const addToMap = (bench: Bench, map: string, layer: string) =>
  bench.sql(
    `insert into karta.map_layers (map_id, layer_id, position)
     select $1, $2, count(*) from karta.map_layers where map_id = $1`,
    [map, layer],
  );

export async function addJob(
  bench: Bench,
  job: {
    type: string;
    payload?: Record<string, unknown>;
    layer?: string;
    upload?: string;
    status?: string;
    by?: string;
  },
): Promise<string> {
  const id = randomUUID();
  await bench.sql(
    `insert into karta.jobs (id, type, status, payload, layer_id, upload_id, created_by, hatchet_run_id)
     values ($1::uuid, $2, $3::karta.job_status, $4, $5, $6, $7, 'run-of-' || $1::text)`,
    [
      id,
      job.type,
      job.status ?? "running",
      JSON.stringify({ job_id: id, ...job.payload }),
      job.layer ?? null,
      job.upload ?? null,
      job.by ?? null,
    ],
  );
  return id;
}

/** What `vector_ingest` or `layer_create` does as it ends well: a layer for the team, or nothing. */
export async function finishLoad(
  bench: Bench,
  jobId: string,
  team: TestTeam,
  file: AddedFile | null,
): Promise<AddedLayer> {
  const layer = await addLayer(bench, { file, managers: [team.id] });
  await bench.sql(
    `update karta.jobs set status = 'succeeded', finished_at = now(), layer_id = $2::uuid,
       result = jsonb_build_object('layer_ids', jsonb_build_array($2::text)) where id = $1`,
    [jobId, layer.id],
  );
  if (file) await bench.sql("update karta.uploads set status = 'done' where id = $1", [file.id]);
  return layer;
}

/** Does the worker's queued `drop_uploaded_table` jobs: only those that Hatchet was given. */
export async function dropTables(bench: Bench): Promise<void> {
  const jobs = await bench.sql(
    `select id, payload ->> 'table' as name from karta.jobs
     where type = 'drop_uploaded_table' and status = 'queued' and hatchet_run_id is not null`,
  );
  for (const { id, name } of jobs) {
    const [used] = await bench.sql("select 1 from karta.layers where source_table = $1", [name]);
    if (used) throw new Error(`${name} still belongs to a layer.`);
    await bench.testDb.query("karta_worker", `drop table if exists karta_data.${name}`);
    await bench.sql("update karta.jobs set status = 'succeeded' where id = $1", [id]);
  }
}

export async function call(bench: Bench, method: string, path: string, body?: unknown) {
  const res = await bench.api.app.request(`/api${path}`, {
    method,
    headers: {
      "x-test-user": bench.admin.id,
      origin: TEST_APP_URL,
      ...(body === undefined ? {} : { "content-type": "application/json" }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  // biome-ignore lint/suspicious/noExplicitAny: answers of many routes.
  let json: any;
  try {
    json = text ? JSON.parse(text) : undefined;
  } catch {
    json = text;
  }
  return { status: res.status, json };
}

/** Does something just after the nth job was cancelled, in the middle of the loop over them. */
export function afterCancel(bench: Bench, work: () => Promise<unknown>, nth = 1) {
  const { queue } = bench.api;
  const cancel = queue.cancel;
  let seen = 0;
  let done = false;
  queue.cancel = async (run) => {
    if (++seen === nth) {
      await work();
      done = true;
    }
    return cancel(run);
  };
  return {
    happened: () => done,
    restore() {
      queue.cancel = cancel;
    },
  };
}

export const lookAt = async (bench: Bench, userId: string) => {
  const { status, json } = await call(bench, "GET", `/users/${userId}/data`);
  if (status !== 200) throw new Error(`${status} ${JSON.stringify(json)}`);
  return json.data as import("../users/data.js").PersonDataJson;
};

export const deleteWithData = (
  bench: Bench,
  userId: string,
  fingerprint: string,
  { others = false, goOn = false } = {},
) =>
  call(
    bench,
    "DELETE",
    `/users/${userId}?data=true&fingerprint=${fingerprint}${others ? "&othersMaps=true" : ""}${goOn ? "&continue=true" : ""}`,
  );
