import { randomUUID } from "node:crypto";
import type {
  AttachmentImportJob,
  AttachmentImportReadJob,
  AttachmentProcessJob,
  CleanupJob,
  DropUploadedTableJob,
  ExportJob,
  GlyphBuildJob,
  LayerCreateJob,
  LayerFieldsJob,
  NoopJob,
  RasterBuildJob,
  RecipeRunJob,
  SpriteBuildJob,
  TileCachePurgeJob,
  VectorIngestJob,
  VectorTileBuildJob,
} from "@karta/job-types";
import {
  and,
  count,
  desc,
  eq,
  getTableColumns,
  inArray,
  isNotNull,
  lt,
  ne,
  notInArray,
  or,
  type SQL,
  sql,
} from "drizzle-orm";
import {
  holdImport,
  refuseImporting,
  refuseLosing,
  releaseAttachments,
} from "../attachments/data.js";
import type { Db } from "../db/client.js";
import { transact } from "../db/retry.js";
import * as schema from "../db/schema.js";
import { ApiError, notThere } from "../errors.js";
import { refuseKey } from "../keys/use.js";
import { readsLayerSql } from "../permissions/managed.js";
import { reason } from "../reason.js";
import { payloadAgain } from "../recipes/retry.js";
import { refuseFieldChange, refuseOpenJobs, refuseScheduled } from "../registry/open-jobs.js";
import { containsPattern, DEFAULT_LIST_LIMIT, type Sort } from "../routes/list-query.js";
import type { StorageLimit } from "../uploads/limit.js";
import { type PersonRef, personRef } from "../users/names.js";
import {
  assertMayCancel,
  assertMayRetry,
  type JobUser,
  seesCountsSql,
  subjectSql,
  visibleJobs,
} from "./access.js";
import { OWN_NEWS_JOB_TYPE, QUIET_JOB_TYPES } from "./events.js";
import {
  DEFAULT_UNFINISHED_LOADS,
  isLoad,
  PERSON_KEY,
  personOf,
  refuseMoreLoads,
} from "./loads.js";
import type { JobQueue, RunState } from "./queue.js";
import { seesSourcesSql, shownErrorSql, withoutToolWords } from "./tool-words.js";

/** Job type = Hatchet task name = payload schema file name (packages/schemas/jobs). */
export interface JobPayloads {
  noop: NoopJob;
  vector_ingest: VectorIngestJob;
  drop_uploaded_table: DropUploadedTableJob;
  sprite_build: SpriteBuildJob;
  glyph_build: GlyphBuildJob;
  tile_cache_purge: TileCachePurgeJob;
  vector_tile_build: VectorTileBuildJob;
  cleanup: CleanupJob;
  export: ExportJob;
  raster_build: RasterBuildJob;
  recipe_run: RecipeRunJob;
  layer_fields: LayerFieldsJob;
  layer_create: LayerCreateJob;
  attachment_process: AttachmentProcessJob;
  attachment_import_read: AttachmentImportReadJob;
  attachment_import: AttachmentImportJob;
}
export type JobType = keyof JobPayloads;
export const JOB_TYPES = [
  "noop",
  "vector_ingest",
  "drop_uploaded_table",
  "sprite_build",
  "glyph_build",
  "tile_cache_purge",
  "vector_tile_build",
  "cleanup",
  "export",
  "raster_build",
  "recipe_run",
  "layer_fields",
  "layer_create",
  "attachment_process",
  "attachment_import_read",
  "attachment_import",
] as const;
/**
 * Housekeeping the system starts on its own, one small job for each photo
 * (D-186), and the look into a zip before anything is added (D-190): the jobs
 * list hides them by default (D-076, D-081).
 */
export const MAINTENANCE_JOB_TYPES: readonly JobType[] = [
  "tile_cache_purge",
  "cleanup",
  "attachment_process",
  "attachment_import_read",
];
/** Those that come by themselves, every hour or with a change, and say nothing later (D-247). */
const HOUSEKEEPING_JOB_TYPES: readonly JobType[] = ["cleanup", "tile_cache_purge"];
const HOUSEKEEPING_DAYS = 30;
export const JOB_STATUSES = schema.jobStatus.enumValues;
export type JobStatus = (typeof JOB_STATUSES)[number];

export type JobRow = typeof schema.jobs.$inferSelect;

/** The database or a transaction: a job can be recorded inside the caller's transaction. */
export type DbOrTx = Db | Parameters<Parameters<Db["transaction"]>[0]>[0];

export interface NewJob<T extends JobType = JobType> {
  type: T;
  /** The payload without job_id; the service adds the job's own id. */
  payload: Omit<JobPayloads[T], "job_id">;
  uploadId?: string | null | undefined;
  layerId?: string | null | undefined;
  createdBy?: string | null | undefined;
}

/** What `GET /api/jobs` sorts by (D-143). */
export const JOB_SORTS = ["created", "started", "finished", "type", "status"] as const;
export type JobSort = (typeof JOB_SORTS)[number];

export interface JobFilter {
  /** Any of these statuses. */
  status?: readonly JobStatus[] | undefined;
  /** Any of these types. */
  type?: readonly string[] | undefined;
  /** Include maintenance jobs (D-076). An explicit `type` returns its jobs regardless. */
  maintenance?: boolean | undefined;
  /** False: without the jobs that went well and aren't news (`isRoutine`, D-176, D-186). */
  routine?: boolean | undefined;
  /** Only jobs this user started (D-145). */
  createdBy?: string | undefined;
  /** Text in the type, the error message or the subject, ignoring case. */
  q?: string | undefined;
  /** Newest first by default; ties go by id. */
  sort?: Sort<JobSort> | undefined;
  /** 1 to 200; 50 by default. */
  limit?: number | undefined;
  offset?: number | undefined;
}

/** A job with what it is about; see `subjectSql`. */
export type ListedJob = SeenJob & { subject: string | null };

/** A page of jobs and how many match before paging. */
export interface JobPage {
  jobs: ListedJob[];
  total: number;
}

/**
 * A job as one person was given it. Without `seesCounts` or `seesSources` they may not see
 * those, or nobody asked.
 */
export type SeenJob = JobRow & { seesCounts?: boolean; seesSources?: boolean };

/** The job as the API returns it: no payload, no Hatchet run id. */
export interface JobJson {
  id: string;
  type: string;
  status: JobStatus;
  progress: number;
  layerId: string | null;
  /** The layers it made, or whose data it loaded; empty until there are any (D-220). */
  layerIds: string[];
  uploadId: string | null;
  result: unknown;
  error: string | null;
  attempts: number;
  createdAt: Date;
  startedAt: Date | null;
  finishedAt: Date | null;
  createdBy: PersonRef | null;
}

/**
 * The result as the person may see it: which teams lost a permission to a
 * replace (D-117) is for admins, what a recipe's steps counted (D-253) for those who can
 * open its source, and what is of its other layers too for those who can open them all.
 * Without a person all of it is left out.
 */
function resultFor(
  user: JobUser | undefined,
  { result, seesCounts, seesSources }: SeenJob,
): unknown {
  if (user === "system" || user?.isAdmin) return result ?? null;
  if (result === null || typeof result !== "object") return result ?? null;
  const left: Record<string, unknown> = { ...result };
  delete left.removed_permissions;
  if (!seesCounts) {
    delete left.step_counts;
    delete left.small_areas;
  }
  if (!seesSources) {
    delete left.repaired;
    delete left.height_unit_assumed;
  }
  return left;
}

/** The error as the person may see it: see tool-words.ts. */
function errorFor(user: JobUser | undefined, job: SeenJob): string | null {
  const all = job.type !== "recipe_run" || user === "system" || user?.isAdmin === true;
  return withoutToolWords(job.error, all || job.seesSources === true);
}

/** From the result, which the worker writes with the layers themselves. */
function layerIdsOf(result: unknown): string[] {
  const ids = (result as { layer_ids?: unknown } | null)?.layer_ids;
  return Array.isArray(ids) ? ids.filter((id) => typeof id === "string") : [];
}

/** A layer of a job, as a reference (D-111). */
export interface JobLayer {
  id: string;
  slug: string;
  title: string;
}

/** Without the name of who started it: the routes fill it in (`NamePeople`). */
export function jobToJson(job: SeenJob, user?: JobUser): JobJson {
  return {
    id: job.id,
    type: job.type,
    status: job.status,
    progress: job.progress,
    layerId: job.layerId,
    layerIds: layerIdsOf(job.result),
    uploadId: job.uploadId,
    result: resultFor(user, job),
    error: errorFor(user, job),
    attempts: job.attempts,
    createdAt: job.createdAt,
    startedAt: job.startedAt,
    finishedAt: job.finishedAt,
    createdBy: personRef(job.createdBy),
  };
}

export interface JobService {
  /**
   * Inserts the job row (`queued`) in the caller's transaction. Call enqueue
   * with the row after that transaction commits (D-061). 409 too_many_loads for a
   * load too many of the person (D-223).
   */
  record<T extends JobType>(tx: DbOrTx, job: NewJob<T>): Promise<JobRow>;
  /** The same 409 before a file is sent: whether they could record a load now. */
  refuseMoreLoads(tx: DbOrTx, userId: string): Promise<void>;
  /** Enqueues a committed job and stores the run id; on failure marks it failed. */
  enqueue(job: JobRow): Promise<JobRow>;
  /** record + commit + enqueue. */
  start<T extends JobType>(job: NewJob<T>): Promise<JobRow>;
  /** The jobs the person sees (D-169; see access.ts). */
  list(filter: JobFilter, user: JobUser): Promise<JobPage>;
  /** 404 job_not_found also for a job the person doesn't see. */
  get(id: string, user: JobUser): Promise<SeenJob>;
  /**
   * failed/cancelled → queued, then a new run (contract: job_not_retryable
   * otherwise). The person must be able to start the same work now.
   */
  retry(id: string, user: JobUser): Promise<JobRow>;
  /** queued/running → cancelled, then asks the queue to cancel the run (best effort). */
  cancel(
    id: string,
    user: JobUser,
    options?: { within?: ((tx: DbOrTx) => Promise<void>) | undefined },
  ): Promise<JobRow>;
  /**
   * Fails the jobs whose run is lost (D-155): queued or running, unchanged for
   * `olderThanMs`, and with a run the queue no longer knows or says has ended;
   * or queued without a run. A running job without one is left alone: the
   * worker has it, and there is nothing to ask about. Stops when the queue cannot be asked. Resolves to
   * how many it failed.
   */
  failLost(options: { olderThanMs: number; signal?: AbortSignal | undefined }): Promise<number>;
  /**
   * Deletes the records of cleanups and purges that succeeded over 30 days ago (D-247),
   * some thousands at a time. Resolves to how many.
   */
  deleteOld(): Promise<number>;
  /**
   * The job's layers that are still there and that the person reads: its own, then
   * those it made. In one query, so that the panel can name them without asking for each.
   */
  layersOf(job: Pick<JobRow, "layerId" | "result">, user: JobUser): Promise<JobLayer[]>;
}

/** Why a job of this type is never retried, whatever its status; null when it can be. */
function neverRetried(job: Pick<JobRow, "type" | "payload">): string | null {
  const payload = job.payload as { layer_id?: unknown } | null;
  // Cleanup runs only on the worker's schedule (D-081). A purge without a layer is from
  // before it purged the tiles of all layers too (D-247).
  if (job.type === "cleanup" || (job.type === "tile_cache_purge" && !payload?.layer_id)) {
    return "The next cleanup runs on schedule.";
  }
  // The recipe may be another one by now, and its owner's rights too (D-253).
  if (job.type === "recipe_run" && payload?.layer_id) return "Run the recipe again instead.";
  // An export carries the rules resolved when it was made (D-099): a new
  // export checks the requester's rights again.
  if (job.type === "export") return "Start a new export instead.";
  // The attachment was marked failed with it, and its file goes (D-186).
  if (job.type === "attachment_process") return "Add the file again instead.";
  // So was the import; its zip goes too (D-190). What it added is skipped the next time.
  if (job.type === "attachment_import_read" || job.type === "attachment_import") {
    return "Send the zip again instead.";
  }
  return null;
}

/** The error of a job whose run is lost (D-155): what happened, then what to do. */
export function lostJobMessage(job: Pick<JobRow, "type" | "payload" | "hatchetRunId">): string {
  const instead = neverRetried(job);
  // Without a run id nobody knows: Hatchet may have made the run and its answer got lost.
  return job.hatchetRunId === null
    ? `The job's start could not be confirmed. ${instead ?? "Retry it."}`
    : `The run was lost before it finished. ${instead ?? "Retry the job."}`;
}

/** The error of a job that could not be handed to Hatchet; why is the operator's, in the log. */
export function notStartedMessage(job: Pick<JobRow, "type" | "payload">): string {
  return `The job could not start, because the job service did not take it. ${
    neverRetried(job) ?? "Retry the job in a few minutes."
  } If it goes on, ask whoever runs this server to look up this job in the server's log.`;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** One line, no longer than max characters. */
export function shortReason(error: unknown, max = 300): string {
  const text = reason(error).replace(/\s+/g, " ").trim();
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

export function createJobService(
  db: Db,
  queue: JobQueue,
  options: { log?: (message: string) => void; maxUnfinishedLoads?: number } & StorageLimit = {},
): JobService {
  const log = options.log ?? (() => {});
  const maxLoads = options.maxUnfinishedLoads ?? DEFAULT_UNFINISHED_LOADS;

  async function get(id: string, user: JobUser): Promise<SeenJob> {
    const [job] = UUID.test(id)
      ? await db
          .select({
            ...getTableColumns(schema.jobs),
            seesCounts: seesCountsSql(user),
            seesSources: seesSourcesSql(user),
          })
          .from(schema.jobs)
          .where(and(eq(schema.jobs.id, id), visibleJobs(user)))
      : [];
    if (!job) throw notThere("job", id);
    return job;
  }

  async function layersOf(
    job: Pick<JobRow, "layerId" | "result">,
    user: JobUser,
  ): Promise<JobLayer[]> {
    const ids = [...new Set([job.layerId, ...layerIdsOf(job.result)])].filter(
      (id): id is string => typeof id === "string" && UUID.test(id),
    );
    if (ids.length === 0) return [];
    const all = user === "system" || user.isAdmin;
    const found = await db
      .select({ id: schema.layers.id, slug: schema.layers.slug, title: schema.layers.title })
      .from(schema.layers)
      .where(
        and(
          inArray(schema.layers.id, ids),
          all ? undefined : readsLayerSql(schema.layers.id, user.id),
        ),
      );
    const byId = new Map(found.map((layer) => [layer.id, layer]));
    return ids.flatMap((id) => byId.get(id) ?? []);
  }

  async function record<T extends JobType>(tx: DbOrTx, job: NewJob<T>): Promise<JobRow> {
    if (isLoad(job.type) && job.createdBy) {
      await refuseMoreLoads(tx, job.createdBy, maxLoads, { lock: true });
    }
    const id = randomUUID();
    const [row] = await tx
      .insert(schema.jobs)
      .values({
        id,
        type: job.type,
        status: "queued",
        // The payload carries its own job id (contract), with ids only (D-061).
        payload: { job_id: id, ...job.payload },
        uploadId: job.uploadId ?? null,
        layerId: job.layerId ?? null,
        createdBy: job.createdBy ?? null,
      })
      .returning();
    if (!row) throw new Error("Inserting the job returned no row.");
    return row;
  }

  async function enqueue(job: JobRow): Promise<JobRow> {
    let runId: string;
    try {
      const person = isLoad(job.type) ? await personOf(db, job) : null;
      runId = await queue.enqueue(
        job.type,
        job.payload as Record<string, unknown>,
        person === null ? undefined : { [PERSON_KEY]: person },
      );
    } catch (e) {
      log(`Could not enqueue job ${job.id} (${job.type}): ${shortReason(e, 1000)}`);
      // Only a job still queued: it may have been cancelled meanwhile.
      const [failed] = await db
        .update(schema.jobs)
        .set({
          status: "failed",
          error: notStartedMessage(job),
          finishedAt: new Date(),
        })
        .where(and(eq(schema.jobs.id, job.id), eq(schema.jobs.status, "queued")))
        .returning();
      if (failed) await releaseAttachments(db, failed);
      return failed ?? get(job.id, "system");
    }
    // The worker may already have moved the job on. Only one run owns the row (D-155):
    // a run that claimed it first keeps it, and the worker refuses this one.
    const [stored] = await db
      .update(schema.jobs)
      .set({ hatchetRunId: sql`coalesce(${schema.jobs.hatchetRunId}, ${runId}::text)` })
      .where(eq(schema.jobs.id, job.id))
      .returning();
    return stored ?? get(job.id, "system");
  }

  /** Fails one lost job and what it was working on, unless the row changed since it was read. */
  async function failLostJob(
    job: Pick<JobRow, "id" | "type" | "status" | "payload" | "hatchetRunId"> & {
      unchangedSince: string;
    },
  ): Promise<boolean> {
    const error = lostJobMessage(job);
    const failed = await transact(db, async (tx) => {
      await holdImport(tx, job);
      const [row] = await tx
        .update(schema.jobs)
        .set({ status: "failed", error, finishedAt: new Date() })
        .where(
          and(
            eq(schema.jobs.id, job.id),
            eq(schema.jobs.status, job.status),
            sql`${schema.jobs.updatedAt} = ${job.unchangedSince}::timestamptz`,
            sql`${schema.jobs.hatchetRunId} is not distinct from ${job.hatchetRunId}::text`,
          ),
        )
        .returning({ uploadId: schema.jobs.uploadId });
      if (!row) return false;
      // As the worker's own failure path does. A reprocess never claims its
      // upload, which is `done` and stays so.
      if ((job.type === "vector_ingest" || job.type === "raster_build") && row.uploadId) {
        await tx
          .update(schema.uploads)
          .set({ status: "failed", error })
          .where(
            and(
              eq(schema.uploads.id, row.uploadId),
              inArray(schema.uploads.status, ["uploaded", "processing"]),
            ),
          );
      }
      await releaseAttachments(tx, job);
      const fontId = (job.payload as { font_id?: unknown } | null)?.font_id;
      if (job.type === "glyph_build" && typeof fontId === "string") {
        // A font that is already ready keeps its earlier build.
        await tx
          .update(schema.fonts)
          .set({ status: "failed", error })
          .where(and(eq(schema.fonts.id, fontId), ne(schema.fonts.status, "ready")));
      }
      return true;
    });
    if (failed) log(`Job ${job.id} (${job.type}) marked failed: ${error}`);
    return failed;
  }

  async function deleteOld(): Promise<number> {
    const old = db
      .select({ id: schema.jobs.id })
      .from(schema.jobs)
      .where(
        and(
          inArray(schema.jobs.type, [...HOUSEKEEPING_JOB_TYPES]),
          eq(schema.jobs.status, "succeeded"),
          lt(schema.jobs.finishedAt, sql`now() - make_interval(days => ${HOUSEKEEPING_DAYS})`),
        ),
      )
      .limit(5000);
    const { rowCount } = await db.delete(schema.jobs).where(inArray(schema.jobs.id, old));
    return rowCount ?? 0;
  }

  return {
    record,
    deleteOld,
    refuseMoreLoads: (tx, userId) => refuseMoreLoads(tx, userId, maxLoads),
    enqueue,

    async start(job) {
      return enqueue(await record(db, job));
    },

    async list(filter, user) {
      const where: SQL[] = [];
      const visible = visibleJobs(user);
      const own = user === "system" ? sql`false` : eq(schema.jobs.createdBy, user.id);
      if (visible) where.push(visible);
      if (filter.status?.length) where.push(inArray(schema.jobs.status, [...filter.status]));
      if (filter.type?.length) where.push(inArray(schema.jobs.type, [...filter.type]));
      else if (!filter.maintenance) {
        const usual = notInArray(schema.jobs.type, [...MAINTENANCE_JOB_TYPES]);
        // Among the news, one's own zip that was read is no maintenance.
        const shown =
          filter.routine === false
            ? or(usual, and(eq(schema.jobs.type, OWN_NEWS_JOB_TYPE), own))
            : usual;
        if (shown) where.push(shown);
      }
      if (filter.routine === false) {
        // The same as `isRoutine`, for this user.
        const notRoutine = or(
          ne(schema.jobs.status, "succeeded"),
          and(
            isNotNull(schema.jobs.createdBy),
            notInArray(schema.jobs.type, [...QUIET_JOB_TYPES]),
            or(ne(schema.jobs.type, OWN_NEWS_JOB_TYPE), own),
          ),
        );
        if (notRoutine) where.push(notRoutine);
      }
      if (filter.createdBy) where.push(eq(schema.jobs.createdBy, filter.createdBy));
      if (filter.q) {
        const pattern = containsPattern(filter.q);
        const match = or(
          sql`${schema.jobs.type}::text ilike ${pattern}`,
          sql`${shownErrorSql(user)} ilike ${pattern}`,
          sql`${subjectSql(user)} ilike ${pattern}`,
        );
        if (match) where.push(match);
      }
      const condition = where.length ? and(...where) : undefined;
      const sort = filter.sort ?? { field: "created", descending: true };
      const column = {
        created: schema.jobs.createdAt,
        started: schema.jobs.startedAt,
        finished: schema.jobs.finishedAt,
        type: schema.jobs.type,
        status: schema.jobs.status,
      }[sort.field];
      // Unstarted and unfinished jobs go last either way.
      const direction = sort.descending ? sql`desc nulls last` : sql`asc nulls last`;
      const [rows, [counted]] = await Promise.all([
        db
          .select({
            ...getTableColumns(schema.jobs),
            subject: subjectSql(user),
            seesCounts: seesCountsSql(user),
            seesSources: seesSourcesSql(user),
          })
          .from(schema.jobs)
          .where(condition)
          .orderBy(
            sql`${column} ${direction}`,
            sort.descending ? desc(schema.jobs.id) : schema.jobs.id,
          )
          .limit(Math.min(Math.max(filter.limit ?? DEFAULT_LIST_LIMIT, 1), 200))
          .offset(Math.max(filter.offset ?? 0, 0)),
        db.select({ total: count() }).from(schema.jobs).where(condition),
      ]);
      return { jobs: rows, total: counted?.total ?? 0 };
    },

    get,
    layersOf,

    async retry(id, user) {
      const current = await get(id, user);
      const never = neverRetried(current);
      if (never) throw new ApiError(409, "job_not_retryable", never);
      const reset = await transact(db, async (tx) => {
        const { isAdmin } = await assertMayRetry(tx, user, current);
        // A replace or reprocess of a layer (D-116) runs one at a time: the
        // layer is locked as the upload completion locks it, then checked.
        const layerId = (current.payload as { layer_id?: unknown } | null)?.layer_id;
        if (
          (current.type === "vector_ingest" || current.type === "raster_build") &&
          typeof layerId === "string"
        ) {
          await tx
            .select({ id: schema.layers.id })
            .from(schema.layers)
            .where(eq(schema.layers.id, layerId))
            .for("update");
          const [active] = await tx
            .select({ id: schema.jobs.id })
            .from(schema.jobs)
            .where(
              and(
                inArray(schema.jobs.type, ["vector_ingest", "raster_build"]),
                eq(schema.jobs.layerId, layerId),
                inArray(schema.jobs.status, ["queued", "running"]),
              ),
            )
            .limit(1);
          if (active) {
            throw new ApiError(
              409,
              "replace_active",
              "Data for this layer is already being replaced or built. Wait until it ends.",
            );
          }
          // Also when someone agreed to lose the attachments (D-186): others may have
          // been added or restored since. They start a new replace, and are asked again.
          await refuseLosing(tx, layerId);
          await refuseImporting(tx, layerId);
        }
        // A field change never runs beside what reads the columns by name (D-178).
        if (typeof layerId === "string") {
          const fields = current.type === "layer_fields";
          if (fields || current.type === "vector_ingest" || current.type === "vector_tile_build") {
            await tx
              .select({ id: schema.layers.id })
              .from(schema.layers)
              .where(eq(schema.layers.id, layerId))
              .for("update");
            if (fields) {
              const { action } = current.payload as { action?: unknown };
              if (user !== "system" && action !== "add") refuseKey(user);
              await refuseScheduled(tx, layerId);
              await refuseOpenJobs(tx, layerId, [
                "layer_fields",
                "vector_ingest",
                "vector_tile_build",
                ...(action === "add" ? [] : (["export"] as const)),
              ]);
            } else {
              await refuseFieldChange(tx, layerId);
            }
          }
        }
        // The file must still be there (D-156). The key-share lock makes a
        // delete of the upload wait, and then see this job queued.
        const uploadId = (current.payload as { upload_id?: unknown } | null)?.upload_id;
        if (typeof uploadId === "string") {
          const [upload] = await tx
            .select({ id: schema.uploads.id })
            .from(schema.uploads)
            .where(eq(schema.uploads.id, uploadId))
            .for("key share");
          if (!upload) {
            throw new ApiError(409, "job_not_retryable", "The uploaded file was deleted.");
          }
        }
        const again =
          current.type === "recipe_run"
            ? await payloadAgain(tx, options, current.payload)
            : undefined;
        if (user !== "system" && isLoad(current.type) && current.createdBy) {
          await refuseMoreLoads(tx, current.createdBy, maxLoads, { lock: true });
        }
        // Guarded: two retries at once start one run, not two.
        const [job] = await tx
          .update(schema.jobs)
          .set({
            status: "queued",
            progress: 0,
            error: null,
            result: null,
            startedAt: null,
            finishedAt: null,
            hatchetRunId: null,
            ...(again ? { payload: again } : {}),
            // An admin's replace may have allowed what a publisher's (D-169) or a
            // key's (D-172) never does.
            ...((!isAdmin || (user !== "system" && user.key)) &&
            current.type === "vector_ingest" &&
            typeof layerId === "string"
              ? { payload: { ...(current.payload as object), keep_row_rules: true } }
              : {}),
          })
          .where(and(eq(schema.jobs.id, id), inArray(schema.jobs.status, ["failed", "cancelled"])))
          .returning();
        if (!job) return undefined;
        if (job.type === "vector_ingest" && job.uploadId) {
          // The upload is loaded again from the start.
          await tx
            .update(schema.uploads)
            .set({ status: "uploaded", error: null })
            .where(
              and(
                eq(schema.uploads.id, job.uploadId),
                inArray(schema.uploads.status, ["uploaded", "processing", "failed"]),
              ),
            );
        }
        return job;
      });
      if (!reset) {
        const job = await get(id, "system");
        throw new ApiError(
          409,
          "job_not_retryable",
          `Only a failed or cancelled job can be retried; this one is ${job.status}.`,
        );
      }
      return enqueue(reset);
    },

    async cancel(id, user, { within } = {}) {
      const seen = await get(id, user);
      const job = await transact(db, async (tx) => {
        await holdImport(tx, seen);
        await assertMayCancel(tx, user, seen);
        await within?.(tx);
        const [cancelled] = await tx
          .update(schema.jobs)
          .set({ status: "cancelled", finishedAt: new Date() })
          .where(and(eq(schema.jobs.id, id), inArray(schema.jobs.status, ["queued", "running"])))
          .returning();
        if (cancelled?.type === "vector_ingest" && cancelled.uploadId) {
          // The upload is not loaded; a retry of the job puts it back to uploaded.
          await tx
            .update(schema.uploads)
            .set({ status: "failed", error: "Loading was cancelled." })
            .where(
              and(
                eq(schema.uploads.id, cancelled.uploadId),
                inArray(schema.uploads.status, ["uploaded", "processing"]),
              ),
            );
        }
        if (cancelled) await releaseAttachments(tx, cancelled, { cancelled: true });
        return cancelled;
      });
      if (!job) {
        const current = await get(id, "system");
        throw new ApiError(
          409,
          "job_not_cancellable",
          `Only a queued or running job can be cancelled; this one is ${current.status}.`,
        );
      }
      // The worker notices through its guarded updates; this only stops the run sooner.
      if (job.hatchetRunId) {
        await queue.cancel(job.hatchetRunId).catch((e: unknown) => {
          log(`Could not cancel Hatchet run ${job.hatchetRunId}: ${shortReason(e, 1000)}`);
        });
      }
      return job;
    },

    async failLost({ olderThanMs, signal }) {
      // Read before the queue is asked: a job that moves on after this no longer
      // matches the update. The time is kept as text, with PostgreSQL's
      // microseconds; a JS Date would lose them and never match.
      const quiet = await db
        .select({
          id: schema.jobs.id,
          type: schema.jobs.type,
          status: schema.jobs.status,
          payload: schema.jobs.payload,
          hatchetRunId: schema.jobs.hatchetRunId,
          unchangedSince: sql<string>`${schema.jobs.updatedAt}::text`,
        })
        .from(schema.jobs)
        .where(
          and(
            or(
              eq(schema.jobs.status, "queued"),
              and(eq(schema.jobs.status, "running"), isNotNull(schema.jobs.hatchetRunId)),
            ),
            sql`${schema.jobs.updatedAt} < now() - make_interval(secs => ${olderThanMs / 1000}::float8)`,
          ),
        )
        // Jobs with a run first: nothing changes when the queue cannot be asked.
        .orderBy(sql`${schema.jobs.hatchetRunId} is null`, schema.jobs.updatedAt);

      let count = 0;
      for (const job of quiet) {
        if (signal?.aborted) break;
        if (job.hatchetRunId !== null) {
          let state: RunState;
          try {
            state = await queue.runState(job.hatchetRunId);
          } catch (e) {
            log(`Could not ask Hatchet about quiet jobs; left as they are: ${shortReason(e)}`);
            break;
          }
          if (state === "active") continue;
        }
        try {
          if (await failLostJob(job)) count++;
        } catch (e) {
          log(`Could not mark lost job ${job.id} failed: ${shortReason(e)}`);
        }
      }
      return count;
    },
  };
}
