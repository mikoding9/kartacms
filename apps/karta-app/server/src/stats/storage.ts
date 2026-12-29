/**
 * What an installation stores (D-263), for `/api/metrics` and for the admin's dashboard:
 * the same three readings, so that an operator and an admin see one number.
 *
 * - **What counts against the limit** is exact: it is the sum that the limit is judged by.
 * - **The database's size** is exact: PostgreSQL's own figure for this database, with
 *   its indexes, the tile cache and every table of `karta_data`.
 * - **What lies in object storage** is an estimate: the sizes that the records give. The
 *   bucket is never listed (rule 6), so a file without a record is not in it, nor the
 *   parts of an upload that was not completed, nor a thumbnail, sprite or font, whose
 *   sizes are not written down.
 */
import { type SQL, sql } from "drizzle-orm";
import * as schema from "../db/schema.js";
import type { DbOrTx } from "../jobs/service.js";
import { installationUsedByKind, type Kind } from "../uploads/limit.js";

/** What the records know of in object storage. */
export const OBJECT_KINDS = [
  "uploads",
  "builds",
  "replaced_builds",
  "exports",
  "attachments",
  "attachment_versions",
  "map_pictures",
] as const;
export type ObjectKind = (typeof OBJECT_KINDS)[number];

export interface StorageUse {
  /** Bytes that count against the installation's limit, by what they are. */
  counted: Record<Kind, number>;
  /** `pg_database_size` of this database. */
  database: number;
  /** Bytes in object storage as the records say, by what they are. */
  objects: Record<ObjectKind, number>;
}

/**
 * One scan of each table. Pending uploads are in by their announced size, and attachments
 * as the dashboard counts them: those whose file has come.
 */
const objectsSql = (): SQL => sql`
  select
    (select coalesce(sum(u.size), 0) from ${schema.uploads} u
      where u.status <> 'aborted')::float8 as uploads,
    (select coalesce(sum(b.size + coalesce(b.tiles_size, 0)), 0) from ${schema.builds} b
      where b.superseded_at is null)::float8 as builds,
    (select coalesce(sum(b.size + coalesce(b.tiles_size, 0)), 0) from ${schema.builds} b
      where b.superseded_at is not null)::float8 as replaced_builds,
    (select coalesce(sum(e.size_bytes), 0) from ${schema.exports} e)::float8 as exports,
    (select coalesce(sum(a.size), 0) from ${schema.attachments} a
      where a.status in ('processing', 'ready'))::float8 as attachments,
    (select coalesce(sum(a.versions_size), 0) from ${schema.attachments} a
      where a.status in ('processing', 'ready'))::float8 as attachment_versions,
    (select coalesce(sum(p.size), 0) from ${schema.mapImages} p)::float8 as map_pictures,
    pg_database_size(current_database())::float8 as database`;

/** Two statements, each a scan of small columns; `docs/operations.md` says what they cost. */
export async function storageUse(tx: DbOrTx): Promise<StorageUse> {
  const counted = await installationUsedByKind(tx);
  const { rows } = await tx.execute<Record<ObjectKind | "database", number>>(objectsSql());
  const { database = 0, ...objects } = rows[0] ?? ({} as Record<string, number>);
  return {
    counted,
    database,
    objects: Object.fromEntries(OBJECT_KINDS.map((kind) => [kind, objects[kind] ?? 0])) as Record<
      ObjectKind,
      number
    >,
  };
}

/** The sum of what counts. */
export const countedBytes = (use: Pick<StorageUse, "counted">): number =>
  Object.values(use.counted).reduce((sum, bytes) => sum + bytes, 0);
