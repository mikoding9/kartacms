/**
 * Loading an upload into a layer: whether it may replace a layer's data (D-116), and
 * the job that loads it.
 */
import { and, eq, inArray, sql } from "drizzle-orm";
import { refuseImporting, refuseLosing } from "../attachments/data.js";
import { APP_NAME } from "../brand.js";
import type { Db, Tx } from "../db/client.js";
import * as schema from "../db/schema.js";
import { ApiError, notAChoice } from "../errors.js";
import type { DbOrTx, JobRow, JobService } from "../jobs/service.js";
import { assertManages, manageRequired } from "../permissions/manage.js";
import { managesLayerSql, readsLayerSql } from "../permissions/managed.js";
import { refuseRecipe } from "../recipes/made.js";
import { refuseFieldChange } from "../registry/open-jobs.js";
import type { UploadUser } from "./access.js";
import { extensionOf } from "./files.js";
import type { ReplaceTarget, UploadKind, UploadRow } from "./types.js";

/** KML is always in longitude and latitude. */
const WITHOUT_SYSTEMS = [".kml", ".kmz"];

/**
 * Whether the file's coordinates may be read in this system (D-119, D-281): 400
 * invalid_body for a raster or KML, 422 srid_not_found when PostGIS doesn't know it.
 */
export async function checkSourceSrid(
  tx: DbOrTx,
  file: { kind: UploadKind; filename: string },
  srid: number,
): Promise<void> {
  if (file.kind === "raster" || WITHOUT_SYSTEMS.includes(extensionOf(file.filename))) {
    throw new ApiError(
      400,
      "invalid_body",
      "A coordinate system can be chosen only for a file with vector data, and not for KML or KMZ.",
    );
  }
  const found = await tx.execute(sql`select 1 from spatial_ref_sys where srid = ${srid}`);
  if (found.rows.length === 0) {
    throw new ApiError(
      422,
      "srid_not_found",
      `${APP_NAME} knows no coordinate system with the number ${srid}. Look up its EPSG code, for example on epsg.io.`,
    );
  }
}

/** The jobs that replace or build a layer's data: one at a time per layer (D-116). */
export const REPLACE_JOB_TYPES = ["vector_ingest", "raster_build", "recipe_run"];

/** `assertManages` for the layer a request's body names: 422 when they can't see it, like checkReplace. */
export async function assertReplaces(
  tx: DbOrTx,
  user: UploadUser,
  layerId: string,
): Promise<{ isAdmin: boolean }> {
  try {
    return await assertManages(tx, user, layerId);
  } catch (e) {
    if (e instanceof ApiError && e.code === "layer_not_found") throw replacedNotFound(layerId);
    throw e;
  }
}

const kindText = (kind: string) => (kind === "raster" ? "a raster" : "vector data");

const replacedNotFound = (layerId: string) => notAChoice("layer", layerId);

/** The first look at a replace, without waiting for the layer's lock. */
export async function checkManagesReplaced(db: Db, layerId: string, userId: string): Promise<void> {
  const [layer] = await db
    .select({
      managed: managesLayerSql(schema.layers.id, userId),
      seen: readsLayerSql(schema.layers.id, userId),
    })
    .from(schema.layers)
    .where(eq(schema.layers.id, layerId));
  if (layer?.managed) return;
  throw layer?.seen ? manageRequired() : replacedNotFound(layerId);
}

/**
 * Whether an upload of this kind may replace the layer's data (D-116): 422
 * when there is no such layer, 409 when it is not an uploaded layer or a
 * replace or build of it is queued or running, 400 when the kinds differ.
 * With `lock`, the layer row is locked for the rest of the transaction, so
 * two completes at once record one job. 409 attachments_lost, too, while its
 * features have attachments (D-186), unless `dropAttachments`; and 409
 * import_active while photos are being added from a zip (D-190).
 */
export async function checkReplace(
  tx: DbOrTx,
  layerId: string,
  /** Undefined while it isn't known: a .zip before it is completed. */
  kind: UploadKind | undefined,
  options: {
    lock?: boolean;
    dropAttachments?: boolean | undefined;
    /** For the layer's own recipe (D-253): nothing else may replace its data. */
    ofRecipe?: boolean;
  } = {},
): Promise<void> {
  const query = tx
    .select({ kind: schema.layers.kind, sourceType: schema.layers.sourceType })
    .from(schema.layers)
    .where(eq(schema.layers.id, layerId));
  const [layer] = options.lock ? await query.for("update") : await query;
  if (!layer) throw replacedNotFound(layerId);
  if (layer.sourceType !== "upload") {
    throw new ApiError(
      409,
      "layer_not_replaceable",
      "Only a layer made from an upload can have its data replaced. Use Refresh for a registered table.",
    );
  }
  if (!options.ofRecipe) await refuseRecipe(tx, layerId);
  if (kind !== undefined && layer.kind !== kind) {
    throw new ApiError(
      400,
      "kind_mismatch",
      `This layer holds ${kindText(layer.kind)}, and the file is ${kindText(kind)}. Choose another file, or upload this one as a new layer.`,
    );
  }
  const [active] = await tx
    .select({ id: schema.jobs.id })
    .from(schema.jobs)
    .where(
      and(
        eq(schema.jobs.layerId, layerId),
        inArray(schema.jobs.type, REPLACE_JOB_TYPES),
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
  await refuseFieldChange(tx, layerId);
  await refuseImporting(tx, layerId);
  if (!options.dropAttachments) await refuseLosing(tx, layerId);
}

/**
 * Records the job that loads an upload: a raster is inspected and processed by
 * one job; the worker creates the layer, published, when it completes (D-103,
 * D-105), or swaps the replaced layer's build (D-116).
 */
export function recordLoad(
  tx: Tx,
  jobs: Pick<JobService, "record">,
  upload: UploadRow,
  load: {
    kind: UploadKind;
    replace: ReplaceTarget | undefined;
    keepRowRules: boolean;
    /** Fail rather than replace rows with none (D-176). */
    refuseEmpty?: boolean | undefined;
    sourceSrid: number | undefined;
    createdBy: string | null;
  },
): Promise<JobRow> {
  const { kind, replace, createdBy } = load;
  const layerId = replace?.layerId.toLowerCase();
  const common = { uploadId: upload.id, layerId: layerId ?? null, createdBy };
  // A replace gives no team anything: the layer has its permissions.
  const team = !layerId && upload.teamId ? { team_id: upload.teamId } : {};
  if (kind === "raster") {
    return jobs.record(tx, {
      type: "raster_build",
      payload: layerId
        ? { upload_id: upload.id, layer_id: layerId }
        : { upload_id: upload.id, ...team },
      ...common,
    });
  }
  return jobs.record(tx, {
    type: "vector_ingest",
    payload: {
      upload_id: upload.id,
      // Optional fields only when given: no nulls, no false (D-117).
      ...(layerId ? { layer_id: layerId } : team),
      ...(replace?.sourceTable !== undefined ? { source_table: replace.sourceTable } : {}),
      ...(replace?.allowDroppedColumns ? { allow_dropped_columns: true } : {}),
      ...(replace?.dropAttachments ? { drop_attachments: true } : {}),
      ...(replace && load.keepRowRules ? { keep_row_rules: true } : {}),
      ...(replace && load.refuseEmpty ? { refuse_empty: true } : {}),
      ...(load.sourceSrid !== undefined ? { source_srid: load.sourceSrid } : {}),
    },
    ...common,
  });
}
