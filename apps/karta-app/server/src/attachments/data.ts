/**
 * Which feature an attachment belongs to (D-186), and what follows from it for
 * whatever changes a layer's data. It belongs to a feature id only in the table
 * and under the id column it was added to: a replace loads a table with a new
 * name, in which the same number is another feature. Every query checks all of
 * it, with `belongsSql` or `liveSql`.
 *
 * Nothing here needs a service, so those that edit, load and queue can use it.
 */
import { createHash } from "node:crypto";
import { and, eq, inArray, isNull, ne, type SQL, sql } from "drizzle-orm";
import { featureIdInfo, type IdLayer } from "../data/query.js";
import * as schema from "../db/schema.js";
import { ApiError } from "../errors.js";
import type { DbOrTx, JobRow } from "../jobs/service.js";

const a = schema.attachments;

type DataLayer = IdLayer & { sourceTable: string | null };

/** The table a layer's features are in, and the column that tells them apart. */
export interface LayerData {
  sourceTable: string;
  idColumn: string;
}

/** Undefined for a layer without a table or a feature id: nothing belongs to it. */
export function layerData(layer: DataLayer): LayerData | undefined {
  const id = featureIdInfo(layer);
  return id && layer.sourceTable !== null
    ? { sourceTable: layer.sourceTable, idColumn: id.column }
    : undefined;
}

/**
 * The fingerprint a client gets with a feature and sends back with its id
 * (D-186), so that an id of other data never finds an attachment. Not the
 * table's name, which is nobody's business; nor a secret: it gives no access.
 */
export function dataToken({ sourceTable, idColumn }: LayerData): string {
  return createHash("sha256")
    .update(JSON.stringify(["karta attachments", sourceTable, idColumn]))
    .digest("hex")
    .slice(0, 16);
}

/** `data` for an answer that holds features; nothing where attachments are off. */
export function itemToken(layer: DataLayer & { attachmentsEnabled: boolean }): { data?: string } {
  const data = layer.attachmentsEnabled ? layerData(layer) : undefined;
  return data ? { data: dataToken(data) } : {};
}

/** The attachments of the layer's present data. */
export function belongsSql(layerId: string, data: LayerData): SQL {
  return sql`(${a.layerId} = ${layerId}::uuid and ${a.sourceTable} = ${data.sourceTable}
    and ${a.idColumn} = ${data.idColumn})`;
}

/** How long an upload's address works at most: 20 MB over a slow line. Storage checks when it starts. */
export const UPLOAD_URL_SECONDS = 15 * 60;

/** Given up, as far as we know: the file never came, and its address no longer works. */
export const givenUpSql = sql`(${a.status} = 'pending'
  and ${a.createdAt} <= now() - make_interval(secs => ${sql.raw(String(UPLOAD_URL_SECONDS))}))`;

/**
 * Those of them that count: not deleted, refused or given up. The worker has the
 * same rule for a replace (`LIVE_SQL` in its attachments.py).
 */
export function liveSql(layerId: string, data: LayerData): SQL {
  return and(
    belongsSql(layerId, data),
    isNull(a.deletedAt),
    ne(a.status, "failed"),
    sql`not ${givenUpSql}`,
  ) as SQL;
}

/** How many live attachments the layer has, also while they are turned off. */
export async function countLive(tx: DbOrTx, layer: DataLayer & { id: string }): Promise<number> {
  const data = layerData(layer);
  if (!data) return 0;
  const [found] = await tx
    .select({ n: sql<number>`count(*)::integer` })
    .from(a)
    .where(liveSql(layer.id, data));
  return found?.n ?? 0;
}

/**
 * 409 attachments_lost while new data would remove live attachments and nobody
 * agreed to that. Call it under the layer's lock, before the job is recorded.
 */
export async function refuseLosing(tx: DbOrTx, layerId: string): Promise<void> {
  const [layer] = await tx.select().from(schema.layers).where(eq(schema.layers.id, layerId));
  const count = layer ? await countLive(tx, layer) : 0;
  if (count === 0) return;
  const files = count === 1 ? "1 photo or file" : `${count} photos and files`;
  throw new ApiError(
    409,
    "attachments_lost",
    `This layer's features have ${files}, which new data would remove.`,
    { count },
  );
}

/** Hides a feature's live attachments with the feature, in the transaction that deletes it. */
export async function hideWithFeature(
  tx: DbOrTx,
  layer: DataLayer & { id: string },
  featureId: SQL,
  userId: string,
): Promise<void> {
  const data = layerData(layer);
  if (!data) return;
  await tx
    .update(a)
    .set({ deletedAt: sql`now()`, deletedBy: userId, deletedWithFeature: true })
    .where(and(liveSql(layer.id, data), sql`${a.featureId} = ${featureId}`));
}

/**
 * The layer's features get another id column: what is left (deleted or refused;
 * it can't change while there are live ones) must never come back, also when the
 * column is changed back and the same ids are other features. As the worker does
 * when a field takes the old column's name.
 */
export async function unbindAll(tx: DbOrTx, layerId: string): Promise<void> {
  await tx.update(a).set({ idColumn: "" }).where(eq(a.layerId, layerId));
}

/** Brings back exactly what `hideWithFeature` hid, unless the clean-up has removed it. */
export async function showWithFeature(
  tx: DbOrTx,
  layer: DataLayer & { id: string },
  featureId: string,
): Promise<void> {
  const data = layerData(layer);
  if (!data) return;
  await tx
    .update(a)
    .set({ deletedAt: null, deletedBy: null, deletedWithFeature: false })
    .where(
      and(belongsSql(layer.id, data), eq(a.featureId, featureId), eq(a.deletedWithFeature, true)),
    );
}

/** What people read on a file whose job ended without looking at it. */
const NOT_PROCESSED = "The file could not be processed. Add it again.";

/** Frees the attachment of an `attachment_process` job that will never finish it. */
export async function failAttachment(
  tx: DbOrTx,
  job: Pick<JobRow, "type" | "payload">,
): Promise<void> {
  const id = (job.payload as { attachment_id?: unknown } | null)?.attachment_id;
  if (job.type !== "attachment_process" || typeof id !== "string") return;
  await tx
    .update(a)
    .set({ status: "failed", error: NOT_PROCESSED })
    .where(and(eq(a.id, id), inArray(a.status, ["pending", "processing"])));
}
