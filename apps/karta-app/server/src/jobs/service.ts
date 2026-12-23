import { randomUUID } from "node:crypto";
import type {
  CleanupJob,
  DropUploadedTableJob,
  ExportJob,
  GlyphBuildJob,
  NoopJob,
  RasterBuildJob,
  SpriteBuildJob,
  TileCachePurgeJob,
  VectorIngestJob,
  VectorTileBuildJob,
} from "@karta/job-types";
import { and, count, desc, eq, inArray, notInArray, or, type SQL, sql } from "drizzle-orm";
import type { Db } from "../db/client.js";
import * as schema from "../db/schema.js";
import { ApiError } from "../errors.js";
import { containsPattern, DEFAULT_LIST_LIMIT, type Sort } from "../routes/list-query.js";
import type { JobQueue } from "./queue.js";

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
] as const;
/** Housekeeping the system starts on its own; the jobs list hides them by default (D-076, D-081). */
export const MAINTENANCE_JOB_TYPES: readonly JobType[] = ["tile_cache_purge", "cleanup"];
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
  /** Only jobs this user started (D-145). */
  createdBy?: string | undefined;
  /** Text in the type or the error message, ignoring case. */
  q?: string | undefined;
  /** Newest first by default; ties go by id. */
  sort?: Sort<JobSort> | undefined;
  /** 1 to 200; 50 by default. */
  limit?: number | undefined;
  offset?: number | undefined;
}

/** A page of jobs and how many match before paging. */
export interface JobPage {
  jobs: JobRow[];
  total: number;
}

/** The job as the API returns it: no payload, no Hatchet run id. */
export interface JobJson {
  id: string;
  type: string;
  status: JobStatus;
  progress: number;
  layerId: string | null;
  uploadId: string | null;
  result: unknown;
  error: string | null;
  attempts: number;
  createdAt: Date;
  startedAt: Date | null;
  finishedAt: Date | null;
  createdBy: string | null;
}

export function jobToJson(job: JobRow): JobJson {
  return {
    id: job.id,
    type: job.type,
    status: job.status,
    progress: job.progress,
    layerId: job.layerId,
    uploadId: job.uploadId,
    result: job.result ?? null,
    error: job.error,
    attempts: job.attempts,
    createdAt: job.createdAt,
    startedAt: job.startedAt,
    finishedAt: job.finishedAt,
    createdBy: job.createdBy,
  };
}

export interface JobService {
  /**
   * Inserts the job row (`queued`) in the caller's transaction. Call enqueue
   * with the row after that transaction commits (D-061).
   */
  record<T extends JobType>(tx: DbOrTx, job: NewJob<T>): Promise<JobRow>;
  /** Enqueues a committed job and stores the run id; on failure marks it failed. */
  enqueue(job: JobRow): Promise<JobRow>;
  /** record + commit + enqueue. */
  start<T extends JobType>(job: NewJob<T>): Promise<JobRow>;
  list(filter?: JobFilter): Promise<JobPage>;
  get(id: string): Promise<JobRow>;
  /** failed/cancelled → queued, then a new run (contract: job_not_retryable otherwise). */
  retry(id: string): Promise<JobRow>;
  /** queued/running → cancelled, then asks the queue to cancel the run (best effort). */
  cancel(id: string): Promise<JobRow>;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** One line, no longer than max characters. */
export function shortReason(error: unknown, max = 300): string {
  const text = (error instanceof Error ? error.message : String(error)).replace(/\s+/g, " ").trim();
  const reason = text || "unknown error";
  return reason.length > max ? `${reason.slice(0, max - 1)}…` : reason;
}

export function createJobService(
  db: Db,
  queue: JobQueue,
  options: { log?: (message: string) => void } = {},
): JobService {
  const log = options.log ?? (() => {});

  async function get(id: string): Promise<JobRow> {
    const [job] = UUID.test(id)
      ? await db.select().from(schema.jobs).where(eq(schema.jobs.id, id))
      : [];
    if (!job) throw new ApiError(404, "job_not_found", `No job with id ${id}.`);
    return job;
  }

  async function record<T extends JobType>(tx: DbOrTx, job: NewJob<T>): Promise<JobRow> {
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
      runId = await queue.enqueue(job.type, job.payload as Record<string, unknown>);
    } catch (e) {
      log(`Could not enqueue job ${job.id} (${job.type}): ${shortReason(e, 1000)}`);
      // Only a job still queued: it may have been cancelled meanwhile.
      const [failed] = await db
        .update(schema.jobs)
        .set({
          status: "failed",
          error: `Could not enqueue the job: ${shortReason(e)}`,
          finishedAt: new Date(),
        })
        .where(and(eq(schema.jobs.id, job.id), eq(schema.jobs.status, "queued")))
        .returning();
      return failed ?? get(job.id);
    }
    // The worker may already have moved the job on; the run id is stored regardless.
    const [stored] = await db
      .update(schema.jobs)
      .set({ hatchetRunId: runId })
      .where(eq(schema.jobs.id, job.id))
      .returning();
    return stored ?? get(job.id);
  }

  return {
    record,
    enqueue,

    async start(job) {
      return enqueue(await record(db, job));
    },

    async list(filter = {}) {
      const where: SQL[] = [];
      if (filter.status?.length) where.push(inArray(schema.jobs.status, [...filter.status]));
      if (filter.type?.length) where.push(inArray(schema.jobs.type, [...filter.type]));
      else if (!filter.maintenance) {
        where.push(notInArray(schema.jobs.type, [...MAINTENANCE_JOB_TYPES]));
      }
      if (filter.createdBy) where.push(eq(schema.jobs.createdBy, filter.createdBy));
      if (filter.q) {
        const pattern = containsPattern(filter.q);
        const match = or(
          sql`${schema.jobs.type}::text ilike ${pattern}`,
          sql`${schema.jobs.error} ilike ${pattern}`,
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
          .select()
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

    async retry(id) {
      const current = await get(id);
      // A sweep run has no layer: the next scheduled sweep does its work (D-076).
      if (
        current.type === "tile_cache_purge" &&
        !(current.payload as { layer_id?: unknown } | null)?.layer_id
      ) {
        throw new ApiError(409, "job_not_retryable", "The next sweep runs on schedule.");
      }
      // Cleanup runs only on the worker's schedule (D-081).
      if (current.type === "cleanup") {
        throw new ApiError(409, "job_not_retryable", "The next cleanup runs on schedule.");
      }
      // An export carries the rules resolved when it was made (D-099): a new
      // export checks the requester's rights again.
      if (current.type === "export") {
        throw new ApiError(409, "job_not_retryable", "Start a new export instead.");
      }
      const reset = await db.transaction(async (tx) => {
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
        const job = await get(id);
        throw new ApiError(
          409,
          "job_not_retryable",
          `Only a failed or cancelled job can be retried; this one is ${job.status}.`,
        );
      }
      return enqueue(reset);
    },

    async cancel(id) {
      await get(id);
      const job = await db.transaction(async (tx) => {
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
        return cancelled;
      });
      if (!job) {
        const current = await get(id);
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
  };
}
