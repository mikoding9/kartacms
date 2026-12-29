/**
 * A fair share of the worker for everyone who loads files (D-223). The worker runs a
 * few loads of one person at once (`karta_worker/loads.py`), and the rest wait in
 * Hatchet; here a person has a limit on how many can wait and run.
 */
import { and, eq, inArray, sql } from "drizzle-orm";
import * as schema from "../db/schema.js";
import { ApiError } from "../errors.js";
import type { DbOrTx, JobRow } from "./service.js";

/** `KARTA_USER_UNFINISHED_LOADS`. */
export const DEFAULT_UNFINISHED_LOADS = 100;

/** Beside the input of a load's run: whose share it takes. The worker's key reads it. */
export const PERSON_KEY = "person";

const LOAD_TYPES: readonly string[] = ["vector_ingest", "raster_build", "recipe_run"];
export const isLoad = (type: string): boolean => LOAD_TYPES.includes(type);

/** A second transaction that adds a load for the person waits for the end of the first. */
async function lockLoads(tx: DbOrTx, userId: string): Promise<void> {
  await tx.execute(
    sql`select pg_advisory_xact_lock(hashtextextended(${`karta.loads:${userId}`}::text, 0))`,
  );
}

/**
 * Whether a layer is being made with this person's rights (D-253), whoever or whatever
 * asked. Holds the same lock as `refuseMoreLoads`, so the answer stays true until the
 * transaction ends, and what a run that has ended takes is seen after it.
 */
export async function isMakingLayer(tx: DbOrTx, userId: string): Promise<boolean> {
  await lockLoads(tx, userId);
  const n = await tx.$count(
    schema.jobs,
    and(
      eq(schema.jobs.type, "recipe_run"),
      inArray(schema.jobs.status, ["queued", "running"]),
      sql`${schema.jobs.payload} ->> 'owner_id' = ${userId}`,
    ),
  );
  return n > 0;
}

/**
 * 409 too_many_loads when the person has as many unfinished loads as they may. With
 * `lock`, for the transaction that adds one, a second one waits for its end. Taken after
 * the locks on the layer and the upload.
 */
export async function refuseMoreLoads(
  tx: DbOrTx,
  userId: string,
  max: number,
  options: { lock?: boolean } = {},
): Promise<void> {
  if (options.lock) await lockLoads(tx, userId);
  const n = await tx.$count(
    schema.jobs,
    and(
      eq(schema.jobs.createdBy, userId),
      inArray(schema.jobs.type, [...LOAD_TYPES]),
      inArray(schema.jobs.status, ["queued", "running"]),
    ),
  );
  if (n >= max) {
    throw new ApiError(
      409,
      "too_many_loads",
      `${max === 1 ? "One file is" : `${max} files are`} waiting or being loaded already, the most for one person at a time. Try again when some are finished, or cancel some of the jobs.`,
    );
  }
}

/** Whose share of the worker a load takes: who started it, or who set the schedule. */
export async function personOf(
  db: DbOrTx,
  job: Pick<JobRow, "type" | "createdBy" | "uploadId" | "payload">,
): Promise<string | null> {
  // Made for its recipe's owner, whoever or whatever asked (D-253).
  if (job.type === "recipe_run") {
    const { owner_id: owner } = job.payload as { owner_id?: unknown };
    return typeof owner === "string" ? owner : null;
  }
  if (job.createdBy !== null || job.uploadId === null) return job.createdBy;
  const [upload] = await db
    .select({ countsFor: schema.uploads.countsFor })
    .from(schema.uploads)
    .where(eq(schema.uploads.id, job.uploadId));
  return upload?.countsFor ?? null;
}
