/**
 * What is queued or running on a layer and must end before something else
 * starts. A field change (D-178) and a replace, a build or an export each read
 * or write the table's columns by name, so none starts while the other is open.
 * Call these under the layer's lock: whoever records such a job holds it too.
 * `refuseFieldChange` is for whatever only a field change stands in the way of.
 */
import { and, eq, inArray, isNotNull } from "drizzle-orm";
import * as schema from "../db/schema.js";
import { ApiError } from "../errors.js";
import type { DbOrTx, JobType } from "../jobs/service.js";

/** The jobs that keep a layer busy, with what to say. The worker has the same words. */
const BUSY = {
  vector_ingest: "The layer's data is being replaced. Try again when that is finished.",
  vector_tile_build: "The layer is being built. Try again when that is finished.",
  export: "The layer is being exported. Try again when that is finished.",
  recipe_run: "The layer is being made again. Try again when that is finished.",
  layer_fields: "The layer's fields are being changed. Try again when that is finished.",
} as const satisfies Partial<Record<JobType, string>>;

export const layerBusy = (message: string) => new ApiError(409, "layer_busy", message);

/** 409 layer_busy while a job of one of these types is queued or running on the layer. */
export async function refuseOpenJobs(
  tx: DbOrTx,
  layerId: string,
  types: readonly (keyof typeof BUSY)[],
): Promise<void> {
  const [open] = await tx
    .select({ type: schema.jobs.type })
    .from(schema.jobs)
    .where(
      and(
        eq(schema.jobs.layerId, layerId),
        inArray(schema.jobs.type, [...types]),
        inArray(schema.jobs.status, ["queued", "running"]),
      ),
    )
    .limit(1);
  if (open) throw layerBusy(BUSY[open.type as keyof typeof BUSY]);
}

/**
 * 409 layer_busy while a field change is queued or running. Making or turning on
 * a schedule (D-176) asks this too, since the worker doesn't look at schedules.
 */
export const refuseFieldChange = (tx: DbOrTx, layerId: string): Promise<void> =>
  refuseOpenJobs(tx, layerId, ["layer_fields"]);

/**
 * Whether the layer reloads from an address (D-176), by the clock or when asked,
 * which would undo a field change. Not one that is turned off.
 */
async function isScheduled(tx: DbOrTx, layerId: string): Promise<boolean> {
  const s = schema.layerSchedules;
  const [found] = await tx
    .select({ layerId: s.layerId })
    .from(s)
    .where(and(eq(s.layerId, layerId), isNotNull(s.url), s.enabled));
  return found !== undefined;
}

/** 409 layer_scheduled for a layer that reloads from an address (D-178). */
export async function refuseScheduled(tx: DbOrTx, layerId: string): Promise<void> {
  if (await isScheduled(tx, layerId)) {
    throw new ApiError(
      409,
      "layer_scheduled",
      "This layer reloads its data from an address, which would undo the change. Turn that off first.",
    );
  }
}
