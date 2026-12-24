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

const i = schema.attachmentImports;

/** The most files a zip can have; the worker refuses one with more (untrusted_zip.py). */
export const IMPORT_MAX_FILES = 10_000;

/** The statuses in which an import keeps its layer from another one, as its unique index says. */
export const ACTIVE_IMPORT = ["uploading", "reading", "preview", "importing"] as const;

/** 409 import_active while photos are being added from a zip (D-190). Call it under the layer's lock. */
export async function refuseImporting(
  tx: DbOrTx,
  layerId: string,
  message = "Photos are being added to this layer from a zip. Wait until that is finished, or stop it.",
): Promise<void> {
  const [found] = await tx
    .select({ id: i.id })
    .from(i)
    .where(and(eq(i.layerId, layerId), eq(i.status, "importing")));
  if (found) throw new ApiError(409, "import_active", message, { importId: found.id });
}

/** The zip came broken and can't be sent on: its import ends, so that another can start. */
export async function failWaitingImport(tx: DbOrTx, uploadId: string): Promise<void> {
  await tx
    .update(i)
    .set({
      status: "failed",
      error: "The zip did not arrive whole. Send it again.",
      finishedAt: sql`now()`,
    })
    .where(and(eq(i.uploadId, uploadId), eq(i.status, "uploading")));
}

/** What an import still has going, for whoever ends it: its open jobs, and its zip. */
export interface ImportWork {
  jobIds: string[];
  uploadIds: string[];
}

/** Of one import, or of all of a layer's. Read it in the transaction that ends or deletes them. */
export async function importWork(
  tx: DbOrTx,
  of: { layerId: string; importId?: string },
): Promise<ImportWork> {
  const imports = await tx
    .select({ id: i.id, uploadId: i.uploadId })
    .from(i)
    .where(and(eq(i.layerId, of.layerId), of.importId ? eq(i.id, of.importId) : undefined));
  if (imports.length === 0) return { jobIds: [], uploadIds: [] };
  const jobs = await tx
    .select({ id: schema.jobs.id })
    .from(schema.jobs)
    .where(
      and(
        inArray(schema.jobs.type, ["attachment_import_read", "attachment_import"]),
        inArray(schema.jobs.status, ["queued", "running"]),
        inArray(
          sql`${schema.jobs.payload}->>'import_id'`,
          imports.map(({ id }) => id),
        ),
      ),
    );
  return {
    jobIds: jobs.map(({ id }) => id),
    uploadIds: imports.flatMap(({ uploadId }) => uploadId ?? []),
  };
}

/** What people read on a file whose job ended without looking at it. */
const NOT_PROCESSED = "The file could not be processed. Add it again.";

const NOT_READ = "The zip could not be read. Send it again.";
const READING_CANCELLED = "Reading the zip was cancelled. Send it again to go on.";
const NOT_FINISHED =
  "It ended before all files were added. Send the same zip again: files that are there already are skipped.";

/** The import a job reads or adds; undefined for a job of another type. */
function importOfJob(job: Pick<JobRow, "type" | "payload">): string | undefined {
  if (job.type !== "attachment_import_read" && job.type !== "attachment_import") return undefined;
  const id = (job.payload as { import_id?: unknown } | null)?.import_id;
  return typeof id === "string" ? id : undefined;
}

/**
 * Locks what an import's job works on, before the job itself is changed: the
 * layer, then the import. The worker takes its locks in this order too, and
 * the other way round each would wait for the other. Nothing for other jobs.
 */
export async function holdImport(tx: DbOrTx, job: Pick<JobRow, "type" | "payload">): Promise<void> {
  const id = importOfJob(job);
  if (id === undefined) return;
  const [of] = await tx.select({ layerId: i.layerId }).from(i).where(eq(i.id, id));
  if (!of) return;
  await tx
    .select({ id: schema.layers.id })
    .from(schema.layers)
    .where(eq(schema.layers.id, of.layerId))
    .for("update");
  await tx.select({ id: i.id }).from(i).where(eq(i.id, id)).for("update");
}

/** Frees what a job was working on that will never finish it: a photo or PDF, or an import. */
export async function releaseAttachments(
  tx: DbOrTx,
  job: Pick<JobRow, "type" | "payload">,
  options: { cancelled?: boolean } = {},
): Promise<void> {
  await failAttachment(tx, job);
  await endImport(tx, job, options.cancelled ?? false);
}

/**
 * An import whose job was cancelled by hand was stopped, or, while the zip was still
 * being read, says so; else it failed. What it added stays.
 */
async function endImport(
  tx: DbOrTx,
  job: Pick<JobRow, "type" | "payload">,
  cancelled: boolean,
): Promise<void> {
  const id = importOfJob(job);
  if (id === undefined) return;
  const reads = job.type === "attachment_import_read";
  await tx
    .update(i)
    .set({
      ...(cancelled && !reads
        ? { status: "stopped" }
        : {
            status: "failed",
            error: cancelled ? READING_CANCELLED : reads ? NOT_READ : NOT_FINISHED,
          }),
      finishedAt: sql`now()`,
    })
    .where(and(eq(i.id, id), eq(i.status, reads ? "reading" : "importing")));
}

async function failAttachment(tx: DbOrTx, job: Pick<JobRow, "type" | "payload">): Promise<void> {
  const id = (job.payload as { attachment_id?: unknown } | null)?.attachment_id;
  if (job.type !== "attachment_process" || typeof id !== "string") return;
  await tx
    .update(a)
    .set({ status: "failed", error: NOT_PROCESSED })
    .where(and(eq(a.id, id), inArray(a.status, ["pending", "processing"])));
}
