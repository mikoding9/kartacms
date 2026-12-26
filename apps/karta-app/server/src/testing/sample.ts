/** For the tests of the sample data (D-219): what the worker does with its file. */
import { randomBytes } from "node:crypto";
import { allStartingStyles } from "../registry/starting-styles.js";
import { givePermission } from "./api.js";
import type { TestDatabase } from "./pg.js";

/** The columns `vector_ingest` makes of the file's tables. */
const TABLES = {
  cities: {
    columns: "name text, country text, population integer, capital boolean",
    row: "'Tokyo', 'Japan', 35676000, true, 'SRID=4326;POINT(139.75 35.69)'",
  },
  earthquakes: {
    columns:
      "place text, magnitude double precision, depth text, depth_km double precision, time timestamptz, event_page text",
    row: "'Japan', 7.1, 'Shallow', 30, now(), 'https://example.test/', 'SRID=4326;POINT(142 38)'",
  },
};

export interface LoadedSample {
  uploadId: string;
  jobId: string;
  cities: string;
  earthquakes: string;
}

/** Ends the queued load of the person's sample data well: its tables, layers and permissions. */
export async function loadSample(testDb: TestDatabase, userId: string): Promise<LoadedSample> {
  const { rows } = await testDb.query(
    "superuser",
    `select u.id, u.team_id, j.id as job_id from karta.uploads u
     join karta.jobs j on j.upload_id = u.id and j.type = 'vector_ingest' and j.status = 'queued'
     where u.uploaded_by = $1 and u.sample is not null`,
    [userId],
  );
  const { id: uploadId, team_id: teamId, job_id: jobId } = rows[0];
  const ids: Record<string, string> = {};
  for (const [name, { columns, row }] of Object.entries(TABLES)) {
    const table = `${name}_${randomBytes(6).toString("hex")}`;
    await testDb.query(
      "karta_worker",
      `create table karta_data.${table}
         (karta_fid bigserial primary key, ${columns}, geom geometry(Point, 4326));
       insert into karta_data.${table}
         (${columns.replace(/ (text|integer|boolean|double precision|timestamptz)/g, "")}, geom)
         values (${row});
       grant select, insert, update, delete on karta_data.${table} to karta_app;
       grant usage on sequence karta_data.${table}_karta_fid_seq to karta_app;`,
    );
    const made = await testDb.query(
      "karta_worker",
      `select karta.register_layer('upload', 'karta_data', $1, 'geom', null, initcap($2),
         $3::jsonb, $4) as id`,
      [table, name, JSON.stringify(allStartingStyles()), uploadId],
    );
    ids[name] = made.rows[0].id;
    if (teamId) {
      await givePermission(testDb, teamId, made.rows[0].id, ["read", "export", "write", "manage"]);
    }
  }
  await testDb.query("superuser", "update karta.uploads set status = 'done' where id = $1", [
    uploadId,
  ]);
  await testDb.query(
    "superuser",
    "update karta.jobs set status = 'succeeded', finished_at = now() where id = $1",
    [jobId],
  );
  return { uploadId, jobId, cities: ids.cities ?? "", earthquakes: ids.earthquakes ?? "" };
}
