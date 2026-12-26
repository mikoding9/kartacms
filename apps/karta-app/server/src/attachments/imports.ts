/**
 * Many photos and PDFs at once, from a zip (D-190): sending it, the preview, the
 * start, and stopping or undoing an import. The worker reads the zip and adds the
 * files; which feature each belongs to is decided here (matching.ts).
 *
 * - For whoever manages the layer. Not for a manager who may edit only some rows:
 *   an import can touch every feature.
 * - Every change locks the layer first, as replacing its data and editing it do.
 *   So what the start decides is of the data the layer has at that moment.
 * - An import is of one table. After a replace it finds nothing any more.
 */
import { createHash } from "node:crypto";
import { and, desc, eq, inArray, type SQL, sql } from "drizzle-orm";
import { hasPlainTable } from "../data/plain-tables.js";
import { type FeatureIdKind, featureIdInfo, source } from "../data/query.js";
import { type EditUser, layerNotFound, layerRights, type Tx, UUID } from "../data/write.js";
import type { Db } from "../db/client.js";
import { pgError } from "../db/errors.js";
import { transact } from "../db/retry.js";
import * as schema from "../db/schema.js";
import { ApiError } from "../errors.js";
import type { DbOrTx, JobRow, JobService } from "../jobs/service.js";
import { assertManages } from "../permissions/manage.js";
import { reason } from "../reason.js";
import { layersBeingReplaced } from "../registry/layers.js";
import { assertRoom, type StorageLimit } from "../uploads/limit.js";
import type { CreatedUpload, UploadService } from "../uploads/service.js";
import {
  ACTIVE_IMPORT,
  belongsSql,
  dataToken,
  type ImportWork,
  importWork,
  type LayerData,
  layerData,
  liveSql,
} from "./data.js";
import { shownName } from "./files.js";
import {
  countsSql,
  examplesSql,
  isMatchable,
  type Matching,
  matchedFileColumns,
  matchSql,
  numberedSql,
  PREVIEW_OUTCOMES,
  resultHashSql,
  sentSql,
  suggestSql,
  WAYS,
  type Way,
} from "./matching.js";

const a = schema.attachments;
const i = schema.attachmentImports;
const f = schema.attachmentImportFiles;

type LayerRow = typeof schema.layers.$inferSelect;
type ImportRow = typeof i.$inferSelect;

/** How long an import can be undone, as long as a deleted attachment is kept (D-186). */
const UNDO_DAYS = 30;
/** How many imports of a layer are listed. */
const LIST_LIMIT = 20;
/** The numbers of an import's files; `toAdd` are those that were to be added at its start. */
export const IMPORT_COUNTS = [
  "files",
  "toAdd",
  "added",
  "skipped",
  "refused",
  "unmatched",
  "unusable",
  "waiting",
] as const;
/**
 * A file's outcome: once the import has started, what became of those that were
 * `matched`, and the preview's outcome of the others.
 */
export const FILE_OUTCOMES = [...PREVIEW_OUTCOMES, "added", "refused", "waiting"] as const;
export type FileOutcome = (typeof FILE_OUTCOMES)[number];

/**
 * Values read per statement while a field is looked for: many fields of a small
 * table, or one field of a large one, where each has a statement of its own sooner.
 */
const SUGGEST_VALUES = 500_000;
/** No further fields are tried after this long: the best so far is suggested. */
const SUGGEST_MS = 12_000;

export interface ImportJson {
  id: string;
  status: ImportRow["status"];
  filename: string;
  /** Bytes of the zip; null once it is deleted. */
  size: number | null;
  field: string | null;
  way: Way | null;
  /** Which data it is of, as `data` of a feature. */
  data: string;
  counts: Record<(typeof IMPORT_COUNTS)[number], number>;
  /** 0 to 1 while reading or importing. */
  progress: number | null;
  error: string | null;
  canUndo: boolean;
  undoUntil: string | null;
  createdAt: string;
  createdBy: { id: string; name: string } | null;
  finishedAt: string | null;
}

export interface PreviewCounts {
  files: number;
  matched: number;
  features: number;
  unmatched: number;
  several: number;
  overLimit: number;
  existing: number;
  repeated: number;
  unusable: number;
}

export interface PreviewJson {
  field: string;
  way: Way;
  suggested: boolean;
  /** The ways that would add something else by the same field. */
  others: { way: Way; matched: number }[];
  counts: PreviewCounts;
  fingerprint: string;
  /** Files found only by a short number, though in different folders: perhaps by mistake. */
  numbered: { files: number; example: { path: string; value: string } } | null;
  examples: { path: string; value: string; featureId: string; title: string | null }[];
}

export interface ImportFileJson {
  /** Its place in the zip: a zip can hold the same path twice. */
  n: number;
  path: string;
  size: number;
  outcome: FileOutcome;
  problem: string | null;
  value: string | null;
  featureId: string | null;
}

export interface NewImport {
  data: string;
  filename: string;
  size: number;
  contentType: string;
}

export interface FileQuery {
  field?: string | undefined;
  way?: Way | undefined;
  status?: readonly FileOutcome[] | undefined;
  offset?: number | undefined;
  limit?: number | undefined;
}

/** Changes check who asks; for the reads, the route's guard has. */
export interface AttachmentImportService {
  create(
    user: EditUser,
    layerId: string,
    input: NewImport,
  ): Promise<{ import: ImportJson; sending: CreatedUpload }>;
  /** The zip has arrived: starts the job that reads it. Harmless twice. */
  complete(
    user: EditUser,
    layerId: string,
    id: string,
    parts: { partNumber: number; etag: string }[] | undefined,
  ): Promise<ImportJson>;
  list(layerId: string): Promise<ImportJson[]>;
  get(layerId: string, id: string): Promise<ImportJson>;
  preview(
    layerId: string,
    id: string,
    chosen: { field?: string | undefined; way?: Way | undefined },
  ): Promise<PreviewJson>;
  files(
    layerId: string,
    id: string,
    query: FileQuery,
  ): Promise<{ files: ImportFileJson[]; total: number }>;
  /** 409 preview_changed unless the result is the one of the preview with this fingerprint. */
  start(
    user: EditUser,
    layerId: string,
    id: string,
    chosen: { field: string; way: Way; fingerprint: string },
  ): Promise<{ import: ImportJson; matched: number }>;
  /** Null when it had not started, and is gone; also for one that is gone already. */
  stop(
    user: EditUser,
    layerId: string,
    id: string,
  ): Promise<{ import: ImportJson | null; stopped: string | null }>;
  /** Hides what the import added; each can be restored, as after a delete by hand. */
  undo(user: EditUser, layerId: string, id: string): Promise<{ removed: number; filename: string }>;
}

const importNotFound = (id: string) =>
  new ApiError(404, "import_not_found", `No import with id ${id} in this layer.`);

const dataReplaced = () =>
  new ApiError(
    409,
    "data_replaced",
    "The layer's data was replaced in the meantime. Reload the page, then send the zip again.",
  );

const previewChanged = () =>
  new ApiError(
    409,
    "preview_changed",
    "The layer or its photos changed since this preview. Look at it again.",
  );

/** Ends what deleted or stopped imports had going: their jobs, then their zips. Never throws. */
export function createImportEnder(
  jobs: Pick<JobService, "cancel">,
  uploads: Pick<UploadService, "dropZip">,
  log: (message: string) => void,
): (work: ImportWork) => Promise<void> {
  return async ({ jobIds, uploadIds }) => {
    for (const id of jobIds) {
      await jobs.cancel(id, "system").catch((e: unknown) => {
        // It ended by itself meanwhile.
        if (e instanceof ApiError) return;
        log(`Could not cancel job ${id} of an import that is over: ${reason(e)}`);
      });
    }
    for (const id of uploadIds) await uploads.dropZip(id);
  };
}

export function createAttachmentImportService(
  db: Db,
  options: {
    jobs: Pick<JobService, "record" | "enqueue" | "cancel">;
    uploads: Pick<UploadService, "createZip" | "completeZip" | "dropZip">;
    perFeature: number;
    dataSchema?: string | undefined;
    log?: ((message: string) => void) | undefined;
  } & StorageLimit,
): AttachmentImportService {
  const { jobs, uploads, perFeature } = options;
  const log = options.log ?? ((m: string) => console.warn(`[karta-app] ${m}`));
  const end = createImportEnder(jobs, uploads, log);

  // --- Who, and which data ---

  /** The layer, locked, for someone who manages it. */
  const managed = async (tx: Tx, user: EditUser, layerId: string): Promise<LayerRow> =>
    (await assertManages(tx, user, layerId)).layer;

  /** The same for a change of the features' photos: refuses who may edit only some rows. */
  async function wholeLayer(tx: Tx, user: EditUser, layerId: string): Promise<LayerRow> {
    const layer = await managed(tx, user, layerId);
    const { write } = await layerRights(tx, user, layer, log);
    if (write.read && write.rowFilter !== null) {
      throw new ApiError(
        403,
        "whole_layer_required",
        "You may edit only some rows of this layer. Adding photos from a zip can touch all of them.",
      );
    }
    return layer;
  }

  /** The layer's present data; refuses while attachments are turned off. */
  function dataOf(layer: LayerRow): LayerData {
    const data = layerData(layer);
    if (!layer.attachmentsEnabled || !data) {
      throw new ApiError(409, "attachments_off", "Photos and files are turned off for this layer.");
    }
    return data;
  }

  async function findLayer(layerId: string): Promise<LayerRow> {
    const [layer] = UUID.test(layerId)
      ? await db.select().from(schema.layers).where(eq(schema.layers.id, layerId))
      : [];
    if (!layer) throw layerNotFound(layerId);
    return layer;
  }

  async function find(tx: DbOrTx, layerId: string, id: string, lock = false): Promise<ImportRow> {
    const query = tx
      .select()
      .from(i)
      .where(and(eq(i.id, id), eq(i.layerId, layerId)));
    const [row] = UUID.test(id) ? await (lock ? query.for("update") : query) : [];
    if (!row) throw importNotFound(id);
    return row;
  }

  /**
   * An import that waits for its start, with the data it is matched with. Another
   * id column is no matter yet: no file has a feature before the start.
   */
  function waiting(layer: LayerRow, row: ImportRow): LayerData {
    const data = dataOf(layer);
    if (row.status !== "preview") {
      throw new ApiError(
        409,
        "import_not_ready",
        row.status === "uploading" || row.status === "reading"
          ? "The zip has not been read yet."
          : "This import has started already, or is over.",
      );
    }
    if (row.sourceTable !== data.sourceTable) throw dataReplaced();
    return data;
  }

  // --- Showing ---

  /** Imports as JSON, newest first. */
  async function show(tx: DbOrTx, layer: LayerRow, id?: string): Promise<ImportJson[]> {
    const data = layerData(layer);
    const undoable = sql<boolean>`(${i.status} in ('done', 'stopped', 'failed')
      and ${i.finishedAt} > now() - make_interval(days => ${UNDO_DAYS}::integer)
      and exists (select 1 from ${a} where ${a.importId} = ${i}.id
        and ${data ? liveSql(layer.id, data) : sql`false`}))`;
    const rows = await tx
      .select({
        row: i,
        // The row of a deleted zip stays for a week, for what may still arrive (D-155).
        size: sql<number | null>`case when ${schema.uploads.status} <> 'aborted'
          then ${schema.uploads.size}::float8 end`,
        createdBy: { id: schema.users.id, name: schema.users.name },
        // Left out at the start since the feature has it: skipped, but never to be added.
        counts: sql<ImportJson["counts"]>`(select json_build_object(
          'files', count(*),
          'toAdd', count(*) filter (where ${f.status} in ('matched', 'added', 'skipped', 'refused')),
          'added', count(*) filter (where ${f.status} = 'added'),
          'skipped', count(*) filter (where ${f.reason} in ('existing', 'repeated')),
          'refused', count(*) filter (where ${f.status} = 'refused'),
          'unmatched', count(*) filter (where ${f.status} = 'unmatched'
            and ${f.reason} not in ('existing', 'repeated')),
          'unusable', count(*) filter (where ${f.status} = 'unusable'),
          'waiting', count(*) filter (where ${f.status} in ('found', 'matched')))
          from ${f} where ${f.importId} = ${i}.id)`,
        progress: sql<number | null>`case when ${i.status} in ('reading', 'importing') then (
          select ${schema.jobs.progress} from ${schema.jobs}
          where ${schema.jobs.type} = case ${i.status} when 'reading'
              then 'attachment_import_read' else 'attachment_import' end
            and ${schema.jobs.payload}->>'import_id' = ${i}.id::text
          order by ${schema.jobs.createdAt} desc limit 1) end`,
        canUndo: undoable,
      })
      .from(i)
      .leftJoin(schema.uploads, eq(schema.uploads.id, i.uploadId))
      .leftJoin(schema.users, eq(schema.users.id, i.createdBy))
      .where(and(eq(i.layerId, layer.id), id === undefined ? undefined : eq(i.id, id)))
      .orderBy(desc(i.createdAt), desc(i.id))
      .limit(LIST_LIMIT);
    return rows.map(({ row, size, createdBy, counts, progress, canUndo }) => {
      const active = row.status === "reading" || row.status === "importing";
      const until = row.finishedAt && new Date(row.finishedAt.getTime() + UNDO_DAYS * 86_400_000);
      return {
        id: row.id,
        status: row.status,
        filename: row.filename,
        size,
        field: row.field,
        way: row.way,
        data: dataToken(row),
        counts,
        progress: active ? Math.min(Math.max(progress ?? 0, 0), 1) : null,
        error: row.error,
        canUndo,
        undoUntil: canUndo && until ? until.toISOString() : null,
        createdAt: row.createdAt.toISOString(),
        createdBy,
        finishedAt: row.finishedAt?.toISOString() ?? null,
      };
    });
  }

  async function showOne(tx: DbOrTx, layer: LayerRow, id: string): Promise<ImportJson> {
    const [found] = UUID.test(id) ? await show(tx, layer, id) : [];
    if (!found) throw importNotFound(id);
    return found;
  }

  // --- Matching ---

  /** The fields a file can be matched by, in the layer's order. */
  const fieldsOf = (layer: LayerRow) =>
    layer.attributes.filter(
      (field) => field.name !== layer.geometryColumn && isMatchable(field.type),
    );

  function assertField(layer: LayerRow, name: string): void {
    if (fieldsOf(layer).some((x) => x.name === name)) return;
    if (!layer.attributes.some((x) => x.name === name) || name === layer.geometryColumn) {
      throw new ApiError(422, "field_not_found", `The layer has no field "${name}".`);
    }
    throw new ApiError(
      400,
      "invalid_field",
      `Files can be matched by text and whole numbers only, not by "${name}".`,
    );
  }

  const matching = (
    layer: LayerRow,
    data: LayerData,
    importId: string,
    { field, way }: { field: string; way: Way },
  ): Matching => ({
    importId,
    layerId: layer.id,
    table: source(layer).table,
    data,
    field,
    way,
    perFeature,
  });

  /** What a preview's result is of, and the result itself: a start must find the same. */
  const fingerprintOf = (m: Matching, result: string): string =>
    createHash("sha256")
      .update(
        JSON.stringify([m.importId, m.data.sourceTable, m.data.idColumn, m.field, m.way, result]),
      )
      .digest("hex")
      .slice(0, 32);

  /** Turns what a long or outdated look at the table ends with into an answer. */
  async function looking<T>(work: () => Promise<T>): Promise<T> {
    try {
      return await work();
    } catch (e) {
      const code = pgError(e)?.code;
      if (code === "57014") {
        throw new ApiError(
          503,
          "query_timed_out",
          "Comparing the file names with the layer took too long. Try again later.",
        );
      }
      // The table or the field went between reading the layer and reading them.
      if (code === "42P01" || code === "42703") throw previewChanged();
      throw e;
    }
  }

  /**
   * One of the matching's statements, not compiled first: PostgreSQL expects far more rows
   * than there are, and would take a third of a second for each statement to compile it.
   */
  const read = <T extends Record<string, unknown>>(query: SQL) =>
    db.transaction(async (tx) => {
      await tx.execute(sql`set local jit = off`);
      return tx.execute<T>(query);
    });

  /**
   * The field, and the way, by which the most files find one feature. Null when
   * no field can be tried. Karta's own row number is never suggested: a photo
   * called 12.jpg would always find a feature by it, and say nothing of it.
   */
  async function suggest(layer: LayerRow, importId: string): Promise<{ field: string } | null> {
    const fields = fieldsOf(layer).filter((field) => field.name !== layer.primaryKey);
    const { table } = source(layer);
    const { rows: size } = await db.execute<{ n: number }>(sql`
      select reltuples::float8 as n from pg_class where oid = to_regclass(
        quote_ident(${layer.sourceSchema}::text) || '.' || quote_ident(${layer.sourceTable}::text))`);
    const perStatement = Math.min(
      Math.max(Math.floor(SUGGEST_VALUES / Math.max(size[0]?.n ?? 0, 1)), 1),
      20,
    );
    const started = Date.now();
    let best: { field: string; files: number; rank: number } | undefined;
    const attempt = async (tried: typeof fields): Promise<void> => {
      if (tried.length === 0 || Date.now() - started > SUGGEST_MS) return;
      try {
        const { rows } = await read<{ i: number } & Record<Way, number>>(
          suggestSql(importId, table, tried),
        );
        for (const row of rows.sort((x, y) => x.i - y.i)) {
          const field = tried[row.i]?.name;
          if (field === undefined) continue;
          for (const [rank, way] of WAYS.entries()) {
            const files = row[way];
            if (files === 0) continue;
            if (!best || files > best.files || (files === best.files && rank < best.rank)) {
              best = { field, files, rank };
            }
          }
        }
      } catch (e) {
        if (!pgError(e)) throw e;
        // One field that can't be read, or takes too long, leaves the others.
        if (tried.length > 1) for (const field of tried) await attempt([field]);
        else log(`Import ${importId}: field ${tried[0]?.name} was not tried: ${reason(e)}`);
      }
    };
    for (let at = 0; at < fields.length; at += perStatement) {
      await attempt(fields.slice(at, at + perStatement));
    }
    const field = best?.field ?? fields[0]?.name;
    return field === undefined ? null : { field };
  }

  /** One way's result: its counts, the examples, and the fingerprint. */
  async function result(
    m: Matching,
    id: { column: string; kind: FeatureIdKind },
    title: string | null,
  ) {
    const { rows } = await read<{
      counts: PreviewCounts;
      result: string;
      sent: [n: number, featureId: string, added: boolean][];
      numbered: PreviewJson["numbered"];
      examples: PreviewJson["examples"];
    }>(sql`
      with ${matchSql(m)}
      select ${countsSql} as counts, ${resultHashSql} as result, ${sentSql} as sent,
        ${numberedSql} as numbered,
        ${examplesSql(m.table, id, title)} as examples
      from match`);
    const [row] = rows;
    if (!row) throw new Error("The matching returned no row.");
    const { counts, examples, numbered, sent } = row;
    return {
      way: m.way,
      sent,
      counts,
      numbered,
      examples,
      fingerprint: fingerprintOf(m, row.result),
      // Also those that need no adding: the second time a zip is sent, most are there.
      found: counts.matched + counts.overLimit + counts.existing + counts.repeated,
    };
  }

  async function previewOf(
    layerId: string,
    id: string,
    chosen: { field?: string | undefined; way?: Way | undefined },
  ): Promise<PreviewJson> {
    const layer = await findLayer(layerId);
    const row = await find(db, layer.id, id);
    const data = waiting(layer, row);
    const key = featureIdInfo(layer);
    if (!key) throw dataReplaced(); // `waiting` has checked it
    if (chosen.field !== undefined) assertField(layer, chosen.field);
    if (!(await hasPlainTable(db, layer, options.dataSchema ?? "karta_data", { log }))) {
      throw layerNotFound(layerId);
    }
    return looking(async () => {
      const field = chosen.field ?? (await suggest(layer, row.id))?.field;
      if (field === undefined) {
        throw new ApiError(
          409,
          "no_field",
          "The layer has no text or whole-number field to match the files with.",
        );
      }
      const title = layer.attributes.some((x) => x.name === layer.popupTitle)
        ? layer.popupTitle
        : null;
      const by = (way: Way) => result(matching(layer, data, row.id, { field, way }), key, title);
      const results: Awaited<ReturnType<typeof result>>[] = [];
      for (const way of WAYS) results.push(await by(way));
      // The first of those that find the most.
      const picked = results.reduce((best, each) =>
        (chosen.way ? each.way === chosen.way : each.found > best.found) ? each : best,
      );
      // A way that sends files only where the picked one does is no choice.
      const goes = new Map(picked.sent.map(([n, featureId]) => [n, featureId]));
      return {
        field,
        way: picked.way,
        suggested: chosen.field === undefined,
        others: results
          .filter(({ sent }) => sent.some(([n, id, added]) => added && goes.get(n) !== id))
          .map(({ way, counts }) => ({ way, matched: counts.matched })),
        counts: picked.counts,
        fingerprint: picked.fingerprint,
        numbered: picked.numbered,
        examples: picked.examples,
      };
    });
  }

  /** A page of files from a query with the columns of `matchedFileColumns`, `n` and `path`. */
  async function page(from: SQL, withSql: SQL, { status, offset = 0, limit = 100 }: FileQuery) {
    const { rows } = await db.execute<{ total: number; files: ImportFileJson[] }>(sql`
      with ${withSql}
      picked as materialized (
        select * from ${from} ${
          status ? sql`where outcome = any(${sql.param([...status])}::text[])` : sql``
        }
      )
      select (select count(*) from picked)::integer as total,
        coalesce((select json_agg(p) from (
          select ${matchedFileColumns} from picked
          order by path collate "C", n limit ${limit}::integer offset ${offset}::integer) p),
          '[]'::json) as files`);
    return { files: rows[0]?.files ?? [], total: rows[0]?.total ?? 0 };
  }

  /** Gives files of an import that has started what its field says of their features now. */
  async function withValues(
    layer: LayerRow,
    row: ImportRow,
    listed: ImportFileJson[],
  ): Promise<ImportFileJson[]> {
    const { field } = row;
    const data = layerData(layer);
    const key = featureIdInfo(layer);
    const ids = [...new Set(listed.flatMap((file) => file.featureId ?? []))];
    if (!key || field === null || ids.length === 0) return listed;
    // Of other data, the same number is another feature.
    if (data?.sourceTable !== row.sourceTable || data.idColumn !== row.idColumn) return listed;
    if (!layer.attributes.some((x) => x.name === field)) return listed;
    const type = { integer: sql`bigint`, uuid: sql`uuid`, text: sql`text` }[key.kind];
    const id = sql`t.${sql.identifier(key.column)}`;
    try {
      const { rows } = await db.execute<{ id: string; value: string | null }>(sql`
        select ${id}::text as id, t.${sql.identifier(field)}::text as value
        from ${source(layer).table} t where ${id} = any(${sql.param(ids)}::${type}[])`);
      const values = new Map(rows.map((r) => [r.id, r.value]));
      return listed.map((file) => ({ ...file, value: values.get(file.featureId ?? "") ?? null }));
    } catch (e) {
      // The table or the field has just gone. The report is of use without.
      const code = pgError(e)?.code;
      if (code === "42P01" || code === "42703") return listed;
      throw e;
    }
  }

  return {
    async create(user, layerId, input) {
      const filename = shownName(input.filename);
      if (!filename) throw new ApiError(400, "invalid_body", "The file needs a name.");
      const may = async (tx: Tx): Promise<LayerRow> => {
        const layer = await wholeLayer(tx, user, layerId);
        if (input.data !== dataToken(dataOf(layer))) throw dataReplaced();
        if ((await layersBeingReplaced(tx, [layer.id])).size > 0) {
          throw new ApiError(
            409,
            "replace_active",
            "The layer's data is being replaced. Add photos once that finishes.",
          );
        }
        const [active] = await tx
          .select({ id: i.id })
          .from(i)
          .where(and(eq(i.layerId, layer.id), inArray(i.status, [...ACTIVE_IMPORT])));
        if (active) {
          throw new ApiError(
            409,
            "import_active",
            "Photos are being added to this layer from another zip. Finish or stop that first.",
            { importId: active.id },
          );
        }
        return layer;
      };
      const { recorded, upload } = await uploads.createZip({ ...input, filename }, user, {
        may: async (tx) => {
          await may(tx);
        },
        record: async (tx, uploadId) => {
          const layer = await managed(tx, user, layerId);
          const [row] = await tx
            .insert(i)
            .values({
              layerId: layer.id,
              ...dataOf(layer),
              uploadId,
              filename,
              createdBy: user.id,
            })
            .returning({ id: i.id });
          if (!row) throw new Error("Inserting the import returned no row.");
          return showOne(tx, layer, row.id);
        },
      });
      return { import: recorded, sending: upload };
    },

    async complete(user, layerId, id, parts) {
      const layer = await transact(db, (tx) => wholeLayer(tx, user, layerId));
      const seen = await find(db, layer.id, id);
      if (seen.status !== "uploading" || !seen.uploadId) return showOne(db, layer, seen.id);
      let job: JobRow;
      try {
        ({ job } = await uploads.completeZip(seen.uploadId, parts, user, async (tx) => {
          const data = dataOf(await wholeLayer(tx, user, layerId));
          const row = await find(tx, layer.id, id, true);
          if (row.status !== "uploading") throw importNotFound(id);
          if (row.sourceTable !== data.sourceTable) throw dataReplaced();
          await tx.update(i).set({ status: "reading" }).where(eq(i.id, row.id));
          return {
            job: await jobs.record(tx, {
              type: "attachment_import_read",
              payload: { import_id: row.id },
              layerId: layer.id,
              createdBy: user.id,
            }),
          };
        }));
      } catch (e) {
        // Completed by another request meanwhile, or ended: say how it is now.
        const now = await showOne(db, layer, id);
        if (e instanceof ApiError && now.status !== "uploading" && now.status !== "failed") {
          return now;
        }
        throw e;
      }
      // After commit (D-061). A failure ends the import.
      await jobs.enqueue(job);
      return showOne(db, layer, id);
    },

    list: async (layerId) => show(db, await findLayer(layerId)),
    get: async (layerId, id) => showOne(db, await findLayer(layerId), id),
    preview: previewOf,

    async files(layerId, id, query) {
      const layer = await findLayer(layerId);
      const row = await find(db, layer.id, id);
      if (row.status === "uploading" || row.status === "reading") return { files: [], total: 0 };
      if (row.status !== "preview") {
        const { files, total } = await page(
          sql`(select ${f.n} as n, ${f.path} as path, ${f.size} as size, ${f.problem} as problem,
              ${f.featureId} as feature_id, null::text as value,
              case when ${f.status} in ('found', 'matched') then 'waiting'
                when ${f.status} not in ('unmatched', 'skipped') then ${f.status}::text
                when ${f.reason} = 'no_feature' then 'unmatched'
                else ${f.reason}::text end as outcome
            from ${f} where ${f.importId} = ${row.id}::uuid) s`,
          sql``,
          query,
        );
        return { files: await withValues(layer, row, files), total };
      }
      const data = waiting(layer, row);
      let { field, way } = query;
      if (field === undefined || way === undefined) {
        ({ field, way } = await previewOf(layerId, id, { field, way }));
      } else assertField(layer, field);
      const m = matching(layer, data, row.id, { field, way });
      return looking(() => page(sql`match`, sql`${matchSql(m)},`, query));
    },

    async start(user, layerId, id, { field, way, fingerprint }) {
      const { layer, matched, job } = await looking(() =>
        transact(db, async (tx) => {
          const layer = await wholeLayer(tx, user, layerId);
          const row = await find(tx, layer.id, id, true);
          const data = waiting(layer, row);
          if ((await layersBeingReplaced(tx, [layer.id])).size > 0) {
            throw new ApiError(
              409,
              "replace_active",
              "The layer's data is being replaced, so nothing can be added to it.",
            );
          }
          // Renamed, removed or of another type since the preview.
          if (!fieldsOf(layer).some((x) => x.name === field)) throw previewChanged();
          const m = matching(layer, data, row.id, { field, way });
          // The preview's statement, which also writes what it finds. The layer's lock
          // keeps its data and its attachments as they are until the commit; another
          // result than the preview's is rolled back.
          const { rows } = await tx.execute<{ result: string; matched: number; more: number }>(sql`
            with ${matchSql(m)},
            written as (
              update ${f} as w set
                status = (case m.outcome when 'matched' then 'matched'
                  else 'unmatched' end)::karta.attachment_import_file_status,
                -- The worker's own skipped are those that were still to be added.
                reason = (case m.outcome when 'matched' then null
                  when 'unmatched' then 'no_feature'
                  else m.outcome end)::karta.attachment_import_file_reason,
                problem = m.problem, feature_id = m.feature_id
              from match m
              where w.import_id = ${row.id}::uuid and w.n = m.n and m.outcome <> 'unusable'
              returning 1
            )
            select ${resultHashSql} as result,
              (count(*) filter (where outcome = 'matched'))::integer as matched,
              greatest(coalesce(sum(size) filter (where outcome = 'matched'), 0)
                - coalesce((select u.size from ${schema.uploads} u
                    where u.id = ${row.uploadId}::uuid and u.status <> 'aborted'), 0), 0)::float8 as more
            from match`);
          const [found] = rows;
          if (!found || fingerprintOf(m, found.result) !== fingerprint) throw previewChanged();
          if (found.matched === 0) {
            throw new ApiError(409, "nothing_matched", "No file of the zip can be added.");
          }
          await tx
            .update(i)
            .set({ status: "importing", field, way, idColumn: data.idColumn, error: null })
            .where(eq(i.id, row.id));
          const job = await jobs.record(tx, {
            type: "attachment_import",
            payload: { import_id: row.id },
            layerId: layer.id,
            createdBy: user.id,
          });
          // The photos will be of who sent the zip. From here on the larger of both counts.
          await assertRoom(tx, options, {
            userId: row.createdBy,
            adding: found.more,
            reader: row.createdBy === user.id ? "self" : "other",
          });
          return { layer, matched: found.matched, job };
        }),
      );
      // After commit (D-061). A failure ends the import.
      await jobs.enqueue(job);
      return { import: await showOne(db, layer, id), matched };
    },

    async stop(user, layerId, id) {
      const { layer, stopped, work } = await transact(db, async (tx) => {
        const layer = await managed(tx, user, layerId);
        const none = { layer, stopped: null, work: undefined };
        const row = await find(tx, layer.id, id, true).catch((e: unknown) => {
          if (e instanceof ApiError) return undefined;
          throw e;
        });
        if (!row || !ACTIVE_IMPORT.some((s) => s === row.status)) return none;
        const work = await importWork(tx, { layerId: layer.id, importId: row.id });
        if (row.status === "importing") {
          await tx
            .update(i)
            .set({ status: "stopped", finishedAt: sql`now()` })
            .where(eq(i.id, row.id));
        } else await tx.delete(i).where(eq(i.id, row.id));
        return { layer, stopped: row.filename, work };
      });
      if (work) await end(work);
      const [now] = UUID.test(id) ? await show(db, layer, id) : [];
      return { import: now ?? null, stopped };
    },

    async undo(user, layerId, id) {
      return transact(db, async (tx) => {
        const layer = await wholeLayer(tx, user, layerId);
        const row = await find(tx, layer.id, id, true);
        const { filename } = row;
        if (ACTIVE_IMPORT.some((s) => s === row.status)) {
          throw new ApiError(409, "import_active", "The import is not over yet. Stop it first.", {
            importId: row.id,
          });
        }
        if (row.status === "undone") return { removed: 0, filename };
        if (!row.finishedAt || Date.now() > row.finishedAt.getTime() + UNDO_DAYS * 86_400_000) {
          throw new ApiError(
            409,
            "undo_expired",
            `An import can be undone for ${UNDO_DAYS} days. Delete the photos one by one instead.`,
          );
        }
        const data = layerData(layer);
        if (!data) return { removed: 0, filename };
        const mine = eq(a.importId, row.id);
        const hidden = await tx
          .update(a)
          .set({ deletedAt: sql`now()`, deletedBy: user.id, deletedWithFeature: false })
          .where(and(mine, liveSql(layer.id, data)))
          .returning({ id: a.id });
        // Those that went with their feature must not come back with it.
        const kept = await tx
          .update(a)
          .set({ deletedWithFeature: false })
          .where(and(mine, belongsSql(layer.id, data), eq(a.deletedWithFeature, true)))
          .returning({ id: a.id });
        if (hidden.length + kept.length > 0) {
          await tx
            .update(i)
            .set({ status: "undone", undoneAt: sql`now()`, undoneBy: user.id })
            .where(eq(i.id, row.id));
        }
        return { removed: hidden.length, filename };
      });
    },
  };
}
