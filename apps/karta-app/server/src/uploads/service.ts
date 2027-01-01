import { createHash, randomUUID } from "node:crypto";
import {
  and,
  count,
  desc,
  eq,
  inArray,
  isNotNull,
  isNull,
  ne,
  notInArray,
  or,
  type SQL,
  sql,
} from "drizzle-orm";
import { failWaitingImport, refuseImporting, refuseLosing } from "../attachments/data.js";
import { APP_NAME } from "../brand.js";
import type { Db } from "../db/client.js";
import { pgError } from "../db/errors.js";
import { transact } from "../db/retry.js";
import * as schema from "../db/schema.js";
import { ApiError, notAChoice } from "../errors.js";
import { visibleJobs } from "../jobs/access.js";
import type { DbOrTx, JobJson, JobRow, JobService } from "../jobs/service.js";
import { jobToJson } from "../jobs/service.js";
import { signedSeconds } from "../keys/use.js";
import { assertManages, manageRequired } from "../permissions/manage.js";
import {
  managesLayerSql,
  managesWholeUploadSql,
  outer,
  readsLayerSql,
} from "../permissions/managed.js";
import { reason } from "../reason.js";
import { refuseRecipe } from "../recipes/made.js";
import { refuseFieldChange } from "../registry/open-jobs.js";
import { containsPattern, DEFAULT_LIST_LIMIT, type Sort } from "../routes/list-query.js";
import { createSemaphore } from "../semaphore.js";
import { chunked } from "../storage/storage.js";
import type { Storage, UploadedPart } from "../storage/types.js";
import { type PersonRef, personRef } from "../users/names.js";
import {
  assertUpload,
  assertUploadTeam,
  type UploadUser,
  uploadNotFound,
  uploadRights,
} from "./access.js";
import { cleanAddresses } from "./addresses.js";
import {
  assertRoom,
  giveAddress,
  type Rooms,
  refusalOf,
  roomsOf,
  type StorageLimit,
  sizeText,
} from "./limit.js";
import { earlierFiles, earlierUpload, replacedUpload, unusedUpload } from "./unused.js";

export type UploadRow = typeof schema.uploads.$inferSelect;
/** A reference to a layer (D-111): the rest is at `GET /api/layers/:id`. */
export interface LayerRef {
  id: string;
  slug: string;
  title: string;
}

/**
 * Formats vector ingest accepts (D-059): CSV, KML and KMZ too (D-119). The
 * worker checks the real format.
 */
export const VECTOR_EXTENSIONS = [
  ".gpkg",
  ".geojson",
  ".json",
  ".fgb",
  ".zip",
  ".csv",
  ".kml",
  ".kmz",
] as const;
/**
 * Rasters (D-106): GeoTIFF (COG and BigTIFF included), JPEG 2000, ERDAS
 * Imagine and ASCII Grid. A zip is vector unless completed as a raster. The
 * worker checks the real driver.
 */
export const RASTER_EXTENSIONS = [".tif", ".tiff", ".jp2", ".img", ".asc"] as const;
/** Every extension an upload may have. */
export const UPLOAD_EXTENSIONS = [...VECTOR_EXTENSIONS, ...RASTER_EXTENSIONS] as const;

/** What an upload is processed as: vector ingest, or a raster build (D-106). */
export type UploadKind = "vector" | "raster";

/**
 * The kind of an upload, from its extension and the kind the panel asked
 * for. A raster extension is always raster; a zip is raster only when asked;
 * anything else is vector. A kind that does not fit the file is refused.
 */
export function uploadKind(filename: string, asked?: UploadKind | undefined): UploadKind {
  const ext = extensionOf(filename);
  const raster = (RASTER_EXTENSIONS as readonly string[]).includes(ext);
  if (raster) {
    if (asked === "vector") {
      throw new ApiError(400, "invalid_kind", `A ${ext} file is a raster, not vector data.`);
    }
    return "raster";
  }
  if (ext === ".zip") return asked ?? "vector";
  if (asked === "raster") {
    throw new ApiError(
      400,
      "invalid_kind",
      `A ${ext || "file without an extension"} is not a raster.`,
    );
  }
  return "vector";
}
/** Files above this use a multipart upload (D-060). */
export const MULTIPART_THRESHOLD = 64 * 1024 * 1024;
/** Default part size (D-060); larger only when a file would need more than MAX_PARTS. */
export const PART_SIZE = 16 * 1024 * 1024;
const MAX_PARTS = 10_000;
/** Lifetime of every pre-signed upload URL, in seconds. */
export const UPLOAD_URL_LIFETIME = 3600;
/** After this long, in milliseconds, no upload URL signed before works, clocks a little apart included. */
export const UPLOAD_URLS_EXPIRED_MS = (UPLOAD_URL_LIFETIME + 5 * 60) * 1000;
/** However often it is touched, an upload is over after this long (D-196). */
const PENDING_AT_MOST_MS = 7 * 24 * 60 * 60_000;
/** How long after an abort its late files are still looked for, and how often each process does. */
const LATE_FILE_WINDOW_MS = 7 * 24 * 60 * 60_000;
const LATE_FILE_DELETES = 3;
/** The grace period of replaced builds (rule 7), for earlier files of replaced data (D-258). */
const REPLACED_GRACE_SECONDS = 24 * 60 * 60;
/** Earlier files of replaced data that one round deletes at most. */
const REPLACED_PER_ROUND = 50;
/**
 * Transactions that wait for storage, at a time. Each holds a connection of the
 * pool's 10, for as long as storage takes to answer.
 */
const STORAGE_TRANSACTIONS = 2;
/** Part URLs signed per call. */
export const MAX_PARTS_PER_CALL = 100;

const age = (ms: number) => sql`now() - make_interval(secs => ${ms / 1000}::float8)`;

export interface UploadSettings {
  maxBytes: number;
  multipartThreshold: number;
  partSize: number;
  /** Every accepted extension: the vector ones, then the raster ones. */
  extensions: string[];
  /** Vector data (D-059); `.zip` is here, and is a raster only when completed as one. */
  vectorExtensions: string[];
  /** Rasters (D-106). */
  rasterExtensions: string[];
}

/** The upload as the API returns it: no storage key, no multipart id. */
export interface UploadJson {
  id: string;
  filename: string;
  size: number;
  contentType: string;
  status: UploadRow["status"];
  error: string | null;
  createdAt: Date;
  updatedAt: Date;
  /** Without the name: the routes fill it in (`NamePeople`). */
  uploadedBy: PersonRef | null;
  /** The team that gets the layers made from it (D-169); null: for admins only. */
  team: { id: string; name: string } | null;
}

/** An upload where uploads are shown (D-198): what the caller can do with its file. */
export interface ShownUpload extends UploadJson {
  /** They may download it, and it is there to download. */
  canDownload: boolean;
  /** What keeps it from being deleted; null: nothing. */
  inUse: "layer" | "job" | null;
  /** It counts for the caller's own storage (D-196). */
  mine: boolean;
  /** The first layers that use it, of those the caller reads; `layerCount` counts all. */
  layers: LayerRef[];
  layerCount: number;
  /** It is an earlier file of a layer whose data was replaced (D-258); null: it is not. */
  earlierOf: {
    /** Null: a layer the caller doesn't read. */
    layer: LayerRef | null;
    /** When the clean-up deletes it at the earliest; null: it is the one before, and stays. */
    deletedAfter: Date | null;
  } | null;
}

/** How many layers a listed upload names. */
const SHOWN_LAYERS = 2;

export function uploadToJson(u: UploadRow, team: UploadJson["team"]): UploadJson {
  return {
    id: u.id,
    filename: u.filename,
    size: u.size,
    contentType: u.contentType,
    status: u.status,
    error: u.error,
    createdAt: u.createdAt,
    updatedAt: u.updatedAt,
    uploadedBy: personRef(u.uploadedBy),
    team,
  };
}

/** The extension, lower case with its dot, or "" (".gpkg" counts as an extension). */
export function extensionOf(filename: string): string {
  const base = filename.split(/[\\/]/).pop() ?? "";
  const dot = base.lastIndexOf(".");
  return dot >= 0 ? base.slice(dot).toLowerCase() : "";
}

/**
 * A storage-safe file name: keeps [A-Za-z0-9._-], collapses everything else
 * to "_", never starts with a dot, at most 100 characters, extension kept.
 * The original name is stored as given and never used as a path.
 */
export function cleanFilename(filename: string): string {
  const clean = (s: string) =>
    s
      .normalize("NFKD")
      .replace(/[\u0300-\u036f]/g, "")
      .replace(/[^A-Za-z0-9._-]+/g, "_");
  const base = filename.split(/[\\/]/).pop() ?? "";
  const dot = base.lastIndexOf(".");
  const rawStem = dot >= 0 ? base.slice(0, dot) : base;
  const rawExt = dot >= 0 ? base.slice(dot + 1) : "";
  const extBody = clean(rawExt)
    .replace(/^[._]+|[._]+$/g, "")
    .slice(0, 20);
  const ext = extBody ? `.${extBody}` : "";
  const stem = clean(rawStem).replace(/^\.+/, "") || "upload";
  return `${stem.slice(0, 100 - ext.length)}${ext}`;
}

/** Part size for a file: the default, or larger so the file needs at most 10,000 parts. */
export function partSizeFor(size: number, partSize: number): number {
  const min = Math.ceil(size / MAX_PARTS);
  if (min <= partSize) return partSize;
  const mib = 1024 * 1024;
  return Math.ceil(min / mib) * mib;
}

export interface NewUpload {
  filename: string;
  size: number;
  contentType: string;
  /** The team that gets the new layers (D-169): a publisher's own; an admin's choice, or none. */
  teamId?: string | null | undefined;
  /**
   * The layer whose data the file is to replace (D-116): refused now, before
   * the file is sent, for what `complete` would refuse. Nothing of it is kept.
   */
  replace?: { layerId: string; dropAttachments?: boolean | undefined } | undefined;
}

export interface UploadPlan {
  filename: string;
  size: number;
  contentType: string;
  storageName: string;
  method: "single" | "multipart";
  partSize: number | undefined;
  partCount: number | undefined;
}

/** Text formats, which a GeoPackage holds in less room. */
const WORDY = new Set([".geojson", ".json", ".kml"]);

function tooLargeMessage({ filename, size }: NewUpload, maxBytes: number): string {
  const [is, most] = [sizeText(size), sizeText(maxBytes)];
  const found = is === most ? "a little more" : is;
  const smaller = WORDY.has(extensionOf(filename))
    ? "Split it, or save it as GeoPackage, which is often smaller."
    : "Split it into smaller files.";
  return `A file can be at most ${most}, and this one is ${found}. ${smaller}`;
}

/** Checks a new upload against the limits and decides how the browser sends it. */
export function planUpload(input: NewUpload, settings: UploadSettings): UploadPlan {
  if (input.size === 0)
    throw new ApiError(400, "empty_file", "The file is empty. Choose another, or save it again.");
  if (input.size > settings.maxBytes) {
    throw new ApiError(413, "file_too_large", tooLargeMessage(input, settings.maxBytes));
  }
  const ext = extensionOf(input.filename);
  if (!settings.extensions.includes(ext)) {
    throw new ApiError(
      415,
      "unsupported_format",
      `Files ending in ${ext || "(no extension)"} cannot be uploaded. ` +
        `Accepted: ${settings.extensions.join(", ")}.`,
    );
  }
  const contentType = input.contentType.trim() || "application/octet-stream";
  const multipart = input.size > settings.multipartThreshold;
  const partSize = multipart ? partSizeFor(input.size, settings.partSize) : undefined;
  return {
    filename: input.filename,
    size: input.size,
    contentType,
    storageName: cleanFilename(input.filename),
    method: multipart ? "multipart" : "single",
    partSize,
    partCount: partSize ? Math.ceil(input.size / partSize) : undefined,
  };
}

export type CreatedUpload =
  | {
      upload: UploadJson;
      method: "single";
      url: string;
      headers: { "Content-Type": string };
    }
  | { upload: UploadJson; method: "multipart"; partSize: number; partCount: number };

/** Completing an upload to replace a layer's data (re-ingest, D-116). */
export interface ReplaceTarget {
  /** The uploaded vector or raster layer whose data the file replaces. */
  layerId: string;
  /** Vector only: the table of the file to load, when it holds several (D-117). */
  sourceTable?: string | undefined;
  /** Vector only: go ahead when row rules or settings use columns the new data lacks (D-117). */
  allowDroppedColumns?: boolean | undefined;
  /** Vector only: go ahead although the features' attachments are lost (D-186). */
  dropAttachments?: boolean | undefined;
}

/**
 * Whether PostGIS knows the SRID a CSV's coordinates are in (D-119): 422
 * srid_not_found otherwise.
 */
export async function checkSourceSrid(tx: DbOrTx, srid: number): Promise<void> {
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
async function assertReplaces(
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

/** Marks a stored upload as sent; undefined when it is no longer pending. */
async function markUploaded(tx: DbOrTx, id: string): Promise<UploadRow | undefined> {
  const [done] = await tx
    .update(schema.uploads)
    .set({ status: "uploaded", multipartUploadId: null, error: null })
    .where(and(eq(schema.uploads.id, id), eq(schema.uploads.status, "pending")))
    .returning();
  return done;
}

/**
 * Records the job that loads an upload: a raster is inspected and processed by
 * one job; the worker creates the layer, published, when it completes (D-103,
 * D-105), or swaps the replaced layer's build (D-116).
 */
function recordLoad(
  tx: DbOrTx,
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

/** A file the server fetches itself (D-176). */
export interface IncomingFile {
  filename: string;
  contentType: string;
  /** Whose upload it is; null: for admins only. */
  teamId: string | null;
  /** The layer whose schedule fetches it. */
  scheduleLayerId: string;
  /** Who set the schedule: it counts for their storage limit (D-196). */
  countsFor: string | null;
  /** Throws when the file is cut short: only one read to its end is stored. */
  body: AsyncIterable<Uint8Array>;
  /** Of the file the layer has: the same one is not stored again. */
  knownSha256: string | null;
}

/** The sample data, which comes with the server (D-219). */
export interface SampleFile {
  filename: string;
  contentType: string;
  body: Uint8Array;
  teamId: string | null;
}

/** How a file that the server fetched replaces a layer's data. */
export interface SystemReplace {
  layerId: string;
  kind: UploadKind;
  sourceTable?: string | undefined;
  sourceSrid?: number | undefined;
}

/** Runs in the transaction, with the upload locked, before it goes; may refuse. */
export interface Within {
  within?: ((tx: DbOrTx, upload: UploadRow) => Promise<void>) | undefined;
}

/**
 * Every method that takes a person checks what they may do (D-169; see
 * access.ts), for a change inside its transaction.
 */
export interface UploadService {
  settings(): UploadSettings;
  create(input: NewUpload, user: UploadUser): Promise<CreatedUpload>;
  signParts(
    id: string,
    partNumbers: number[],
    user: UploadUser,
  ): Promise<{ partNumber: number; url: string }[]>;
  /**
   * Completes the upload and records its job: `vector_ingest`, or
   * `raster_build` for a raster (by extension, or a zip with kind raster).
   * With `replace`, the job replaces that layer's data (D-116). With
   * `sourceSrid`, a CSV's coordinates are in that coordinate system (D-119).
   */
  complete(
    id: string,
    parts: { partNumber: number; etag: string }[] | undefined,
    user: UploadUser,
    kind?: UploadKind | undefined,
    replace?: ReplaceTarget | undefined,
    sourceSrid?: number | undefined,
  ): Promise<{ upload: UploadJson; job: JobJson }>;
  abort(id: string, user: UploadUser, options?: Within): Promise<UploadJson>;
  /**
   * Starts sending the zip of an import of photos (D-190). Whoever manages the
   * layer sends its parts and aborts it, as any upload; else nobody finds it here.
   * `may` refuses, before storage is touched and again with the row; `record`
   * writes the import that names it.
   */
  createZip<T>(
    input: Omit<NewUpload, "teamId">,
    user: UploadUser,
    steps: { may: (tx: Tx) => Promise<void>; record: (tx: Tx, uploadId: string) => Promise<T> },
  ): Promise<{ recorded: T; upload: CreatedUpload }>;
  /**
   * Checks that the zip has arrived, as `complete` does. `work` runs in the
   * transaction that marks it so, before its row is locked.
   */
  completeZip<T extends object>(
    id: string,
    parts: UploadedPart[] | undefined,
    user: UploadUser,
    work: (tx: Tx) => Promise<T>,
  ): Promise<T>;
  /**
   * Deletes the zip of an import that is over. Its record stays, as an aborted
   * upload's: a file that arrives late is still found. Never throws.
   */
  dropZip(id: string): Promise<void>;
  /**
   * Stores a file the server fetches (D-176) as a pending upload that nobody
   * started, a part at a time, never all of it in memory. Resolves to null, with
   * nothing kept, when it is the known one. Stops reading, with 409 storage_limit,
   * as soon as the file is larger than what `countsFor` may still store.
   */
  receive(file: IncomingFile): Promise<{ id: string; sha256: string } | null>;
  /**
   * In the caller's transaction, what `complete` with `replace` does for a
   * person, as the server itself: it locks the layer, and never removes a row
   * rule or a setting. Enqueue the job after the commit.
   */
  recordReplace(tx: DbOrTx, id: string, replace: SystemReplace): Promise<JobRow>;
  /**
   * Stores the sample data as the person's own upload, and records and starts its load
   * (D-219), with the checks of `create` and `complete`. 409 sample_exists when they have
   * some already, also with two requests at once.
   */
  storeSample(file: SampleFile, user: UploadUser): Promise<void>;
  /** Gives up a received upload that no job will read. Never throws. */
  discard(id: string): Promise<void>;
  /**
   * Aborts uploads still pending `olderThanMs` after their last change (D-155).
   * One that fails is logged and tried again next time. Resolves to how many
   * it aborted.
   */
  abortAbandoned(options: {
    olderThanMs: number;
    signal?: AbortSignal | undefined;
  }): Promise<number>;
  /**
   * Deletes the stored file and the record (D-156): 409 upload_in_use while a
   * layer came from it or a job that reads it is queued or running, and 409
   * upload_pending while the browser may still be sending the file. `user` null: the
   * server itself, which has checked whose file it is.
   */
  delete(id: string, user: UploadUser | null, options?: Within): Promise<void>;
  /**
   * The upload, if nothing but `exceptLayer` uses it; 409 upload_in_use
   * otherwise, and 403 not_in_team when it isn't a file of the person's teams.
   * For a layer that is deleted together with its file.
   */
  checkUnused(id: string, exceptLayer: string, user: UploadUser): Promise<UploadJson>;
  /**
   * Deletes what came to addresses whose upload or attachment is gone (D-196), and
   * deletes the objects of aborted uploads again, once their signed URLs have
   * expired (D-155): a PUT under way during the abort stores its file after it.
   * Resolves to how many it deleted.
   */
  deleteLateFiles(options?: { signal?: AbortSignal | undefined }): Promise<number>;
  /** `delete`, with any failure logged: false when the file was kept. */
  tryDelete(id: string, user: UploadUser): Promise<boolean>;
  /**
   * Deletes what the layer's schedule fetched before `currentId`, except the
   * last file that was loaded before it (D-176): never one that a person
   * uploaded, nor one that `delete` would keep. A failure is logged and tried
   * again next time. Resolves to how many it deleted.
   */
  tidyScheduled(
    layerId: string,
    currentId: string,
    signal?: AbortSignal | undefined,
  ): Promise<number>;
  /**
   * Deletes what schedules fetched for layers that are gone, or that have no
   * schedule any more, as `tidyScheduled` does. The file in use stays.
   */
  deleteLeftScheduled(options?: { signal?: AbortSignal | undefined }): Promise<number>;
  /**
   * Deletes the earlier files of layers whose data was replaced (D-258): of the files
   * loaded into a living layer, the present one and the one before stay. Never a file
   * that `delete` would keep. Resolves to how many it deleted.
   */
  deleteReplaced(options?: { signal?: AbortSignal | undefined }): Promise<number>;
  /**
   * Writes down since when no layer and no job has used each file, and, with
   * `unusedUploadDays`, deletes those that nothing has used for so long (D-258).
   * Resolves to how many it deleted.
   */
  deleteUnused(options?: { signal?: AbortSignal | undefined }): Promise<number>;
  /** An admin sees every upload; anyone else those of their teams. */
  list(
    filter: UploadFilter,
    user: UploadUser,
  ): Promise<{ uploads: ShownUpload[]; total: number; totalSize: number; ownSize: number }>;
  /** With the jobs and layers of it that the person may see. */
  get(
    id: string,
    user: UploadUser,
  ): Promise<{ upload: ShownUpload; jobs: JobJson[]; layers: LayerRef[] }>;
}

/** What `GET /api/uploads` sorts by (D-143). */
export const UPLOAD_SORTS = ["created", "filename", "size", "status"] as const;
export const UPLOAD_STATUSES = schema.uploadStatus.enumValues;

export interface UploadFilter {
  status?: readonly UploadRow["status"][] | undefined;
  /** Text in the filename, ignoring case. */
  q?: string | undefined;
  /** True: only stored files that no layer and no job uses (D-258). False: the others. */
  unused?: boolean | undefined;
  /** Newest first by default; ties go by id. */
  sort?: Sort<(typeof UPLOAD_SORTS)[number]> | undefined;
  limit?: number | undefined;
  offset?: number | undefined;
}

type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The storage has another file than was announced, or none; the log says what. */
const NOT_WHOLE = "The file did not arrive whole. Upload it again.";

function notPending(upload: UploadRow): ApiError {
  return new ApiError(
    409,
    "upload_not_pending",
    "This file has arrived already, or its upload was stopped. Reload the page to see which.",
    { status: upload.status },
  );
}

export const sampleExists = () =>
  new ApiError(
    409,
    "sample_exists",
    "You have the sample data already. Remove it first to load it again.",
  );

/** The body, until it is more than what the person or the installation may still store (D-196, D-263). */
async function* whileItFits(
  body: AsyncIterable<Uint8Array>,
  rooms: Rooms | undefined,
): AsyncGenerator<Uint8Array> {
  let size = 0;
  for await (const chunk of body) {
    size += chunk.byteLength;
    const refused = rooms && refusalOf(rooms, size, "schedule");
    if (refused) throw refused;
    yield chunk;
  }
}

export function createUploadService(
  db: Db,
  storage: Storage,
  jobs: JobService,
  options: {
    maxBytes: number;
    /**
     * How long an earlier file of replaced data stays after it left the two that are kept
     * (D-258): KARTA_BUILD_GRACE_PERIOD, a day when undefined.
     */
    replacedGraceSeconds?: number | undefined;
    /** KARTA_UNUSED_UPLOAD_DAYS (D-258); undefined or 0: such files are kept. */
    unusedUploadDays?: number | undefined;
    log?: (message: string) => void;
  } & StorageLimit,
): UploadService {
  const settings: UploadSettings = {
    maxBytes: options.maxBytes,
    multipartThreshold: MULTIPART_THRESHOLD,
    partSize: PART_SIZE,
    extensions: [...UPLOAD_EXTENSIONS],
    vectorExtensions: [...VECTOR_EXTENSIONS],
    rasterExtensions: [...RASTER_EXTENSIONS],
  };
  const log = options.log ?? (() => {});

  async function load(id: string): Promise<UploadRow> {
    const [upload] = UUID.test(id)
      ? await db.select().from(schema.uploads).where(eq(schema.uploads.id, id))
      : [];
    if (!upload) throw uploadNotFound(id);
    return upload;
  }

  async function toJson(tx: DbOrTx, upload: UploadRow): Promise<UploadJson> {
    const [team] = upload.teamId
      ? await tx
          .select({ id: schema.teams.id, name: schema.teams.name })
          .from(schema.teams)
          .where(eq(schema.teams.id, upload.teamId))
      : [];
    return uploadToJson(upload, team ?? null);
  }

  /**
   * The person's rights on the upload, held; refuses what they may not do.
   * Resolves to the same check, for the row once it is locked.
   */
  async function check(
    tx: DbOrTx,
    id: string,
    user: UploadUser,
    action: Parameters<typeof assertUpload>[2],
  ): Promise<(upload: UploadRow) => void> {
    const find = async () => {
      const [upload] = UUID.test(id)
        ? await tx.select().from(schema.uploads).where(eq(schema.uploads.id, id))
        : [];
      if (!upload) throw uploadNotFound(id);
      return upload;
    };
    // What it is for never changes.
    if ((await find()).forAttachments) {
      if (action === "read" || action === "delete") throw uploadNotFound(id);
      await assertSendsZip(tx, id, user);
      return () => {};
    }
    const rights = await uploadRights(tx, user);
    const assert = (upload: UploadRow) => assertUpload(rights, upload, action);
    assert(await find());
    return assert;
  }

  /** The zip of an import (D-190) is for whoever manages the import's layer, and unknown to others. */
  async function assertSendsZip(tx: DbOrTx, id: string, user: UploadUser): Promise<void> {
    const [of] = await tx
      .select({ layerId: schema.attachmentImports.layerId })
      .from(schema.attachmentImports)
      .where(eq(schema.attachmentImports.uploadId, id));
    if (!of) throw uploadNotFound(id);
    await assertManages(tx, user, of.layerId).catch((e: unknown) => {
      throw e instanceof ApiError ? uploadNotFound(id) : e;
    });
  }

  /** The first look at a replace, without waiting for the layer's lock. */
  async function checkManagesReplaced(layerId: string, userId: string): Promise<void> {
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

  const slot = createSemaphore(STORAGE_TRANSACTIONS);
  /** A transaction that calls storage: waits for a slot before it takes a connection. */
  const storageTransaction: Db["transaction"] = (work, config) =>
    slot(() => db.transaction(work, config));
  /** Aborted uploads whose object this process deleted again, and how many times. */
  const lateDeletes = new Map<string, number>();

  /** Locks the upload's row for the rest of the transaction. */
  async function lock(tx: DbOrTx, id: string): Promise<UploadRow> {
    const [upload] = UUID.test(id)
      ? await tx.select().from(schema.uploads).where(eq(schema.uploads.id, id)).for("update")
      : [];
    if (!upload) throw uploadNotFound(id);
    return upload;
  }

  /**
   * Counts as a change of a pending upload, so the abandoned-upload pass leaves
   * it alone (D-155). Waits for a pass or an abort that has it locked, and then
   * refuses.
   */
  async function touch(id: string): Promise<void> {
    const touched = await db
      .update(schema.uploads)
      .set({ updatedAt: new Date() })
      .where(and(eq(schema.uploads.id, id), eq(schema.uploads.status, "pending")))
      .returning({ id: schema.uploads.id });
    if (touched.length === 0) throw notPending(await load(id));
  }

  /**
   * Deletes everything storage has of an upload. The object goes even after an
   * abort: a multipart upload that completed but whose job was refused is a
   * single object by now. Both are harmless when there is nothing.
   */
  async function deleteStored(upload: UploadRow): Promise<void> {
    if (upload.multipartUploadId) {
      await storage.abortMultipartUpload(upload.storageKey, upload.multipartUploadId);
    }
    await storage.delete(upload.storageKey);
  }

  /** Aborts an upload locked by `tx`. Storage first: if it fails, the row stays pending. */
  async function abortLocked(tx: DbOrTx, upload: UploadRow): Promise<UploadRow> {
    await deleteStored(upload);
    const [aborted] = await tx
      .update(schema.uploads)
      .set({ status: "aborted", multipartUploadId: null })
      .where(eq(schema.uploads.id, upload.id))
      .returning();
    if (!aborted) throw new Error("Aborting the upload returned no row.");
    if (upload.forAttachments) {
      // An import that waits for this zip would keep the layer from another.
      await tx
        .delete(schema.attachmentImports)
        .where(
          and(
            eq(schema.attachmentImports.uploadId, upload.id),
            eq(schema.attachmentImports.status, "uploading"),
          ),
        );
    }
    return aborted;
  }

  async function discard(id: string): Promise<void> {
    try {
      await storageTransaction(async (tx) => {
        const upload = await lock(tx, id);
        if (upload.status === "pending") await abortLocked(tx, upload);
      });
    } catch (e) {
      // Still pending: the abandoned-upload pass takes it (D-155).
      log(`Could not give up upload ${id}; it is tried again later: ${reason(e)}`);
    }
  }

  /** For a query over uploads: what `ShownUpload` adds. */
  const shown = (user: UploadUser) => ({
    canDownload: sql<boolean>`(${schema.uploads.status} not in ('pending', 'aborted')
      and ${user.isAdmin ? sql`true` : managesWholeUploadSql(schema.uploads.id, user.id)})`,
    // As `refuseInUse` decides.
    inUse: sql<ShownUpload["inUse"]>`case
      when exists (select 1 from ${schema.layers} il where il.upload_id = ${outer(schema.uploads.id)})
        then 'layer'
      when exists (select 1 from ${schema.jobs} ij where ij.upload_id = ${outer(schema.uploads.id)}
        and ij.type <> 'drop_uploaded_table' and ij.status in ('queued', 'running'))
        then 'job' end`,
    mine: sql<boolean>`(${schema.uploads.countsFor} is not distinct from ${user.id}::uuid)`,
  });

  /** What `ShownUpload` says of the layers of these uploads: those in use, and the earlier files. */
  async function layersOf(
    found: { id: string; status: UploadRow["status"]; inUse: ShownUpload["inUse"] }[],
    user: UploadUser,
  ): Promise<Map<string, Pick<ShownUpload, "layers" | "layerCount" | "earlierOf">>> {
    const seen = user.isAdmin ? sql<boolean>`true` : readsLayerSql(schema.layers.id, user.id);
    const ref = {
      id: schema.layers.id,
      slug: schema.layers.slug,
      title: schema.layers.title,
      uploadId: schema.layers.uploadId,
      seen,
    };
    const used = found.filter((f) => f.inUse === "layer").map((f) => f.id);
    const idle = found
      .filter((f) => f.inUse === null && f.status !== "pending" && f.status !== "aborted")
      .map((f) => f.id);
    const [using, earlier] = await Promise.all([
      used.length
        ? db
            .select(ref)
            .from(schema.layers)
            .where(inArray(schema.layers.uploadId, used))
            .orderBy(schema.layers.createdAt, schema.layers.id)
        : [],
      earlierFiles(db, idle, options.replacedGraceSeconds ?? REPLACED_GRACE_SECONDS),
    ]);
    const before = earlier.length
      ? await db
          .select(ref)
          .from(schema.layers)
          .where(
            inArray(
              schema.layers.id,
              earlier.map((e) => e.layerId),
            ),
          )
      : [];
    const asRef = ({ id, slug, title }: (typeof using)[number]): LayerRef => ({ id, slug, title });
    return new Map(
      found.map(({ id }) => {
        const mine = using.filter((l) => l.uploadId === id);
        const was = earlier.find((e) => e.uploadId === id);
        const layer = was && before.find((l) => l.id === was.layerId && l.seen);
        return [
          id,
          {
            layers: mine
              .filter((l) => l.seen)
              .slice(0, SHOWN_LAYERS)
              .map(asRef),
            layerCount: mine.length,
            earlierOf: was
              ? { layer: layer ? asRef(layer) : null, deletedAfter: was.deletedAfter }
              : null,
          },
        ];
      }),
    );
  }

  const NO_LAYERS = { layers: [], layerCount: 0, earlierOf: null };

  /** 409 upload_in_use when a layer (other than `exceptLayer`) or an unfinished job needs the file. */
  async function refuseInUse(
    tx: DbOrTx,
    id: string,
    user: UploadUser,
    exceptLayer?: string,
  ): Promise<void> {
    // Jobs before layers: a load that finishes in between shows as its layers.
    const [job] = await tx
      .select({ id: schema.jobs.id })
      .from(schema.jobs)
      .where(
        and(
          eq(schema.jobs.uploadId, id),
          // It drops the layer's table and never reads the file.
          ne(schema.jobs.type, "drop_uploaded_table"),
          inArray(schema.jobs.status, ["queued", "running"]),
        ),
      )
      .limit(1);
    const using = await tx
      .select({
        id: schema.layers.id,
        slug: schema.layers.slug,
        title: schema.layers.title,
        seen: user.isAdmin ? sql<boolean>`true` : readsLayerSql(schema.layers.id, user.id),
      })
      .from(schema.layers)
      .where(
        and(
          eq(schema.layers.uploadId, id),
          exceptLayer ? ne(schema.layers.id, exceptLayer) : undefined,
        ),
      )
      .orderBy(schema.layers.createdAt);
    if (!job && using.length === 0) return;
    // Only layers the person reads are named, in `layers`: the panel lists them after the message.
    const layers: LayerRef[] = using
      .filter((l) => l.seen)
      .map(({ id, slug, title }) => ({ id, slug, title }));
    const byLayer = `${exceptLayer ? "Another" : "A"} layer still uses this file.`;
    throw new ApiError(
      409,
      "upload_in_use",
      using.length ? byLayer : "A job is still reading this file.",
      { layers },
    );
  }

  /** `user` null: the server itself, tidying up. */
  async function deleteUpload(
    id: string,
    user: UploadUser | null,
    { within }: Within = {},
  ): Promise<void> {
    await storageTransaction(async (tx) => {
      const assert = user && (await check(tx, id, user, "delete"));
      // The lock holds off whatever would use the file: a layer or a job that
      // references the upload needs a key-share lock on this row.
      const upload = await lock(tx, id);
      assert?.(upload);
      // With the record gone, nothing would find a file that arrives later.
      if (upload.status === "pending") {
        throw new ApiError(
          409,
          "upload_pending",
          "The file is still being uploaded. Abort it first.",
        );
      }
      if (
        upload.status === "aborted" &&
        Date.now() - upload.updatedAt.getTime() < UPLOAD_URLS_EXPIRED_MS
      ) {
        throw new ApiError(
          409,
          "upload_pending",
          "The upload was aborted a moment ago and may still be arriving. Try again in an hour.",
        );
      }
      await refuseInUse(tx, upload.id, user ?? { id: "", isAdmin: true });
      await within?.(tx, upload);
      await tx.delete(schema.uploads).where(eq(schema.uploads.id, upload.id));
      // Last, so a storage failure brings the record back.
      await deleteStored(upload);
    });
  }

  /**
   * Deletes the files of `found` that still are what `still` says once their row is
   * locked, best effort: how many went. What is in use by then stays, without a word.
   */
  async function deleteFound(
    found: { id: string }[],
    still: SQL,
    signal: AbortSignal | undefined,
    said: (id: string) => string,
  ): Promise<number> {
    let count = 0;
    for (const { id } of found) {
      if (signal?.aborted) break;
      let spared = false;
      try {
        await deleteUpload(id, null, {
          within: async (tx) => {
            const [row] = await tx
              .select({ id: schema.uploads.id })
              .from(schema.uploads)
              .where(and(eq(schema.uploads.id, id), still));
            spared = !row;
            if (spared) throw new Error("The file is needed again.");
          },
        });
        count++;
        log(said(id));
      } catch (e) {
        const expected = spared || (e instanceof ApiError && e.code === "upload_in_use");
        if (!expected) {
          log(`Could not delete upload ${id}; it is tried again later: ${reason(e)}`);
        }
      }
    }
    return count;
  }

  /** Files that schedules fetched, best effort: how many went. */
  async function deleteScheduled(
    files: { id: string }[],
    signal: AbortSignal | undefined,
  ): Promise<number> {
    let count = 0;
    for (const { id } of files) {
      if (signal?.aborted) break;
      try {
        await deleteUpload(id, null);
        count++;
      } catch (e) {
        log(`Could not delete upload ${id} of a schedule; it is tried again later: ${reason(e)}`);
      }
    }
    return count;
  }

  /**
   * Deletes a file of another size than announced, best effort. Its upload goes on: the
   * right file can still be sent.
   */
  async function dropWrongFile(id: string): Promise<void> {
    try {
      await storageTransaction(async (tx) => {
        // Again under the lock: the right one may have come, and be in use.
        const upload = await lock(tx, id);
        if (upload.status !== "pending") return;
        const head = await storage.head(upload.storageKey);
        if (head && head.size !== upload.size) await storage.delete(upload.storageKey);
      });
    } catch (e) {
      log(`Could not delete the file of upload ${id}, which has another size: ${reason(e)}`);
    }
  }

  /**
   * Checks that a pending upload's file is in storage, joining its parts, and then
   * does `work` in a transaction, which marks the upload sent or resolves to
   * undefined when it no longer could.
   */
  async function arrive<T extends object>(
    upload: UploadRow,
    parts: UploadedPart[] | undefined,
    work: (tx: Tx) => Promise<T | undefined>,
  ): Promise<T> {
    await touch(upload.id);

    if (upload.multipartUploadId) {
      const count = partCountOf(upload);
      const byNumber = new Map((parts ?? []).map((p) => [p.partNumber, p.etag]));
      const missing: number[] = [];
      for (let n = 1; n <= count; n++) if (!byNumber.has(n)) missing.push(n);
      const extra = [...byNumber.keys()].filter((n) => n < 1 || n > count);
      if (missing.length || extra.length) {
        throw new ApiError(
          409,
          "upload_incomplete",
          missing.length
            ? `Parts missing: ${missing.slice(0, 20).join(", ")}${missing.length > 20 ? ", …" : ""}.`
            : `Unknown part numbers: ${extra.join(", ")}; the upload has ${count} parts.`,
        );
      }
      try {
        await storage.completeMultipartUpload(
          upload.storageKey,
          upload.multipartUploadId,
          [...byNumber].map(([partNumber, etag]) => ({ partNumber, etag })),
        );
      } catch (e) {
        // Joined already: by another request at the same time, or by one that ended before
        // it could say so here. Nothing else puts a file under this key.
        const joined = await storage.head(upload.storageKey).catch(() => null);
        if (joined?.size !== upload.size) {
          log(`Completing multipart upload ${upload.id} failed: ${reason(e)}`);
          throw new ApiError(409, "upload_incomplete", NOT_WHOLE);
        }
      }
    }

    const head = await storage.head(upload.storageKey);
    if (!head || head.size !== upload.size) {
      const found = head ? `${head.size} bytes` : "no file";
      log(`Upload ${upload.id}: storage has ${found}; ${upload.size} bytes were announced.`);
      if (upload.multipartUploadId) {
        // The multipart upload is gone now; it cannot be resumed, so the upload fails.
        const gone = await storage.delete(upload.storageKey).then(
          () => true,
          (e: unknown) => {
            log(`Could not delete the file of upload ${upload.id}: ${reason(e)}`);
            return false;
          },
        );
        await db
          .update(schema.uploads)
          .set({
            status: "failed",
            multipartUploadId: null,
            // It counts as long as its file is there (D-196).
            ...(gone ? { countsFor: null } : {}),
            error: NOT_WHOLE,
          })
          .where(and(eq(schema.uploads.id, upload.id), eq(schema.uploads.status, "pending")));
        if (upload.forAttachments) await failWaitingImport(db, upload.id);
      } else if (head) await dropWrongFile(upload.id);
      throw new ApiError(409, "upload_incomplete", NOT_WHOLE);
    }

    const recorded = await transact(db, work).catch(async (e: unknown) => {
      // Refused (say, under the layer's lock): the stored file is whole and
      // the multipart upload is gone, so the upload stays pending as a
      // single object and can be completed again.
      if (upload.multipartUploadId) {
        await db
          .update(schema.uploads)
          .set({ multipartUploadId: null })
          .where(and(eq(schema.uploads.id, upload.id), eq(schema.uploads.status, "pending")))
          .catch(() => {});
      }
      throw e;
    });
    if (!recorded) {
      // Aborted or deleted meanwhile, perhaps before storage completed the
      // file. If another completion won instead, the file is in use.
      const [now] = await db.select().from(schema.uploads).where(eq(schema.uploads.id, upload.id));
      if (!now || now.status === "aborted") {
        await storage.delete(upload.storageKey).catch((e: unknown) => {
          log(`Could not delete the file of upload ${upload.id}, aborted meanwhile: ${reason(e)}`);
        });
      }
      throw now ? notPending(now) : uploadNotFound(upload.id);
    }
    return recorded;
  }

  /**
   * The limit again, at the end of the transaction that completes an upload: it may have
   * been lowered since the start. The upload is counted already.
   */
  const assertStillRoom = (tx: Tx, upload: UploadRow, user: UploadUser): Promise<void> =>
    assertRoom(tx, options, {
      userId: upload.countsFor,
      adding: upload.size,
      reader: upload.countsFor === user.id ? "self" : "other",
      agreed: true,
    });

  /** Records a planned upload and signs where to send it; see `createZip` for the steps. */
  async function begin<T = undefined>(
    plan: UploadPlan,
    user: UploadUser,
    owned: { teamId: string | null; forAttachments?: boolean },
    steps: {
      may: (tx: Tx) => Promise<void>;
      record?: (tx: Tx, uploadId: string) => Promise<T>;
    },
  ): Promise<{ recorded: T; upload: CreatedUpload }> {
    // Before storage is touched, and again with the row.
    await transact(db, steps.may);
    const id = randomUUID();
    // Relative to the storage prefix (rule 5); never built from the raw name.
    const storageKey = `uploads/${id}/${plan.storageName}`;
    const multipartUploadId =
      plan.method === "multipart"
        ? await storage.createMultipartUpload(storageKey, { contentType: plan.contentType })
        : null;
    let made: { row: UploadRow | undefined; recorded: T };
    try {
      made = await transact(db, async (tx) => {
        await steps.may(tx);
        const [row] = await tx
          .insert(schema.uploads)
          .values({
            id,
            storageKey,
            filename: plan.filename,
            size: plan.size,
            contentType: plan.contentType,
            status: "pending",
            multipartUploadId,
            partSize: plan.partSize ?? null,
            uploadedBy: user.id,
            countsFor: user.id,
            ...owned,
          })
          .returning();
        if (plan.method === "single") {
          await giveAddress(tx, {
            key: storageKey,
            userId: user.id,
            size: plan.size,
            seconds: UPLOAD_URL_LIFETIME,
          });
        }
        const recorded = (await steps.record?.(tx, id)) as T;
        await assertRoom(tx, options, { userId: user.id, adding: plan.size, reader: "self" });
        return { row, recorded };
      });
    } catch (e) {
      if (multipartUploadId) {
        await storage.abortMultipartUpload(storageKey, multipartUploadId).catch(() => {});
      }
      throw e;
    }
    const { row, recorded } = made;
    if (!row) throw new Error("Inserting the upload returned no row.");
    const upload = await toJson(db, row);
    if (plan.method === "multipart" && plan.partSize && plan.partCount) {
      const { partSize, partCount } = plan;
      return { recorded, upload: { upload, method: "multipart", partSize, partCount } };
    }
    const url = await storage.presignPut(storageKey, {
      expiresIn: signedSeconds(user, UPLOAD_URL_LIFETIME),
      contentType: plan.contentType,
      size: plan.size,
    });
    const headers = { "Content-Type": plan.contentType };
    return { recorded, upload: { upload, method: "single", url, headers } };
  }

  function partCountOf(upload: UploadRow): number {
    return upload.partSize ? Math.ceil(upload.size / upload.partSize) : 0;
  }

  /** Every part has the same size but the last, which has the rest. */
  const partSizeOf = ({ size, partSize }: UploadRow, partNumber: number): number =>
    partSize ? Math.min(partSize, size - (partNumber - 1) * partSize) : size;

  return {
    settings: () => ({
      ...settings,
      extensions: [...settings.extensions],
      vectorExtensions: [...settings.vectorExtensions],
      rasterExtensions: [...settings.rasterExtensions],
    }),

    async create(input, user) {
      const teamId = input.teamId ?? null;
      const may = async (tx: Tx) => {
        await assertUploadTeam(tx, await uploadRights(tx, user), teamId);
        // Before the file is sent for nothing; checked again when it is complete.
        await jobs.refuseMoreLoads(tx, user.id);
      };
      const { replace } = input;
      if (replace) {
        // What `complete` asks before it touches storage, in its order. A .zip
        // says what it holds only there.
        const zip = extensionOf(input.filename) === ".zip";
        const kind = zip ? undefined : uploadKind(input.filename);
        if (kind === "raster" && replace.dropAttachments) {
          throw new ApiError(400, "invalid_body", "`dropAttachments` is for vector data only.");
        }
        if (!UUID.test(replace.layerId)) throw notAChoice("layer", replace.layerId);
        if (!user.isAdmin) await checkManagesReplaced(replace.layerId, user.id);
        await checkReplace(db, replace.layerId, kind, {
          dropAttachments: replace.dropAttachments,
        });
      }
      const { upload } = await begin(planUpload(input, settings), user, { teamId }, { may });
      return upload;
    },

    async createZip(input, user, steps) {
      const plan = planUpload(input, { ...settings, extensions: [".zip"] });
      return begin(plan, user, { teamId: null, forAttachments: true }, steps);
    },

    async signParts(id, partNumbers, user) {
      await transact(db, (tx) => check(tx, id, user, "send"));
      const upload = await load(id);
      if (upload.status !== "pending") throw notPending(upload);
      if (!upload.multipartUploadId) {
        throw new ApiError(
          409,
          "upload_not_multipart",
          "This upload is a single PUT; it has no parts to sign.",
        );
      }
      const count = partCountOf(upload);
      const bad = partNumbers.filter((n) => n < 1 || n > count);
      if (bad.length) {
        throw new ApiError(
          400,
          "invalid_part_number",
          `Part numbers must be between 1 and ${count}; got ${bad.join(", ")}.`,
        );
      }
      const multipartId = upload.multipartUploadId;
      await touch(id);
      return Promise.all(
        [...new Set(partNumbers)].map(async (partNumber) => ({
          partNumber,
          url: await storage.presignUploadPart(upload.storageKey, multipartId, partNumber, {
            expiresIn: signedSeconds(user, UPLOAD_URL_LIFETIME),
            size: partSizeOf(upload, partNumber),
          }),
        })),
      );
    },

    async complete(givenId, parts, user, askedKind, replace, sourceSrid) {
      await transact(db, (tx) => check(tx, givenId, user, "send"));
      const upload = await load(givenId);
      // The row's own id, never the URL's: the job's payload is compared as text.
      const id = upload.id;
      if (upload.forAttachments) {
        throw new ApiError(
          409,
          "upload_for_photos",
          "This zip is for adding photos to a layer. It can't be loaded as data.",
        );
      }
      if (upload.status !== "pending") throw notPending(upload);
      // Checked before storage is touched: a wrong kind, target or SRID changes nothing.
      const kind = uploadKind(upload.filename, askedKind);
      if (sourceSrid !== undefined) {
        if (extensionOf(upload.filename) !== ".csv") {
          throw new ApiError(
            400,
            "invalid_body",
            "A coordinate system can be chosen only for a CSV file.",
          );
        }
        await checkSourceSrid(db, sourceSrid);
      }
      if (replace) {
        if (
          kind === "raster" &&
          (replace.sourceTable !== undefined ||
            replace.allowDroppedColumns ||
            replace.dropAttachments)
        ) {
          throw new ApiError(
            400,
            "invalid_body",
            "`sourceTable`, `allowDroppedColumns` and `dropAttachments` are for vector data only.",
          );
        }
        if (!UUID.test(replace.layerId)) {
          throw notAChoice("layer", replace.layerId);
        }
        const { layerId, dropAttachments } = replace;
        // First whether they manage it: anything else would tell about a layer they can't see.
        if (!user.isAdmin) await checkManagesReplaced(layerId, user.id);
        await checkReplace(db, layerId, kind, { dropAttachments });
      }
      // Marks it uploaded and records the ingest in one transaction; enqueue after commit (D-061).
      const recorded = await arrive(upload, parts, async (tx) => {
        // Checked again under the layer's lock: the person still manages it
        // (D-169), and one replace per layer at a time (D-116).
        let isAdmin = false;
        if (replace) {
          isAdmin = (await assertReplaces(tx, user, replace.layerId)).isAdmin;
          await checkReplace(tx, replace.layerId, kind, {
            lock: true,
            dropAttachments: replace.dropAttachments,
          });
        }
        // Held before the upload's row is locked.
        const rights = await uploadRights(tx, user);
        const done = await markUploaded(tx, id);
        if (!done) return undefined;
        // Still in the team that gets the new layers.
        assertUpload(rights, done, "send");
        const job = await recordLoad(tx, jobs, done, {
          kind,
          replace,
          // Only an admin removes a row rule (D-169), and not with a key (D-172).
          keepRowRules: !isAdmin || Boolean(user.key),
          sourceSrid,
          createdBy: user.id,
        });
        await assertStillRoom(tx, done, user);
        return { done, job };
      });
      const job = await jobs.enqueue(recorded.job);
      return { upload: await toJson(db, await load(id)), job: jobToJson(job, user) };
    },

    async completeZip(id, parts, user, work) {
      const upload = await load(id);
      if (upload.status !== "pending") throw notPending(upload);
      return arrive(upload, parts, async (tx) => {
        const done = await work(tx);
        // Thrown, so that nothing of the work stays.
        const sent = await markUploaded(tx, upload.id);
        if (!sent) throw notPending(await load(upload.id));
        await assertStillRoom(tx, sent, user);
        return done;
      });
    },

    async dropZip(id) {
      try {
        await storageTransaction(async (tx) => {
          const upload = await lock(tx, id);
          if (upload.status !== "aborted") await abortLocked(tx, upload);
        });
      } catch (e) {
        // The worker deletes it too, when an import it was at work on ends.
        if (e instanceof ApiError && e.code === "upload_not_found") return;
        log(`Could not delete the zip of upload ${id}; the clean-up will: ${reason(e)}`);
      }
    },

    async abort(id, user, { within } = {}) {
      return storageTransaction(async (tx) => {
        const assert = await check(tx, id, user, "abort");
        const upload = await lock(tx, id);
        assert(upload);
        if (upload.status !== "pending") throw notPending(upload);
        await within?.(tx, upload);
        return toJson(tx, await abortLocked(tx, upload));
      });
    },

    async receive(file) {
      const id = randomUUID();
      const storageKey = `uploads/${id}/${cleanFilename(file.filename)}`;
      const { contentType, countsFor } = file;
      const rooms = await roomsOf(db, options, countsFor);
      const hash = createHash("sha256");
      const partSize = partSizeFor(settings.maxBytes, settings.partSize);
      const insert = (tx: DbOrTx, values: { size: number; multipartUploadId?: string }) =>
        tx.insert(schema.uploads).values({
          id,
          storageKey,
          filename: file.filename,
          contentType,
          status: "pending",
          partSize: values.multipartUploadId ? partSize : null,
          uploadedBy: null,
          countsFor,
          teamId: file.teamId,
          scheduleLayerId: file.scheduleLayerId,
          ...values,
        });
      let multipartId: string | undefined;
      let recorded = false;
      let size = 0;
      try {
        const parts: UploadedPart[] = [];
        const send = async (part: Uint8Array) => {
          if (multipartId === undefined) {
            multipartId = await storage.createMultipartUpload(storageKey, { contentType });
            // Before the parts: if this process dies, the abandoned-upload pass finds them (D-155).
            await insert(db, { size: 0, multipartUploadId: multipartId });
            recorded = true;
          }
          parts.push(await storage.uploadPart(storageKey, multipartId, parts.length + 1, part));
        };
        // One part is held back: a file that fits in one is sent whole.
        let held: Uint8Array | undefined;
        for await (const part of chunked(whileItFits(file.body, rooms), partSize)) {
          if (held) await send(held);
          hash.update(part);
          size += part.byteLength;
          held = part;
        }
        if (!held) throw new ApiError(400, "empty_file", "The file is empty.");
        const sha256 = hash.digest("hex");
        if (sha256 === file.knownSha256) {
          if (multipartId !== undefined) {
            await storage.abortMultipartUpload(storageKey, multipartId);
            await db.delete(schema.uploads).where(eq(schema.uploads.id, id));
          }
          return null;
        }
        // The size before the file is whole, so that nobody else takes the room meanwhile.
        const known = multipartId !== undefined;
        await transact(db, async (tx) => {
          if (known) {
            await tx
              .update(schema.uploads)
              .set({ size })
              .where(and(eq(schema.uploads.id, id), eq(schema.uploads.status, "pending")));
          } else await insert(tx, { size });
          await assertRoom(tx, options, { userId: countsFor, adding: size, reader: "schedule" });
        });
        recorded = true;
        if (multipartId === undefined) {
          await storage.put(storageKey, held, { contentType });
        } else {
          await send(held);
          await storage.completeMultipartUpload(storageKey, multipartId, parts);
        }
        const head = await storage.head(storageKey);
        if (head?.size !== size) {
          throw new Error(`Storage has ${head?.size ?? "no"} bytes of a file of ${size}.`);
        }
        await db
          .update(schema.uploads)
          .set({ multipartUploadId: null, partSize: null })
          .where(and(eq(schema.uploads.id, id), eq(schema.uploads.status, "pending")));
        return { id, sha256 };
      } catch (e) {
        if (recorded) await discard(id);
        else if (multipartId !== undefined) {
          await storage.abortMultipartUpload(storageKey, multipartId).catch(() => {});
        }
        throw e;
      }
    },

    async recordReplace(tx, id, { layerId, kind, sourceTable, sourceSrid }) {
      await checkReplace(tx, layerId, kind, { lock: true });
      const done = await markUploaded(tx, id);
      if (!done) throw notPending(await load(id));
      return recordLoad(tx, jobs, done, {
        kind,
        replace: { layerId, sourceTable },
        keepRowRules: true,
        refuseEmpty: true,
        sourceSrid,
        createdBy: null,
      });
    },

    async storeSample({ filename, contentType, body, teamId }, user) {
      const id = randomUUID();
      const storageKey = `uploads/${id}/${cleanFilename(filename)}`;
      const size = body.byteLength;
      const may = async (tx: Tx) => assertUploadTeam(tx, await uploadRights(tx, user), teamId);
      try {
        await transact(db, async (tx) => {
          await may(tx);
          await tx.insert(schema.uploads).values({
            id,
            storageKey,
            filename,
            size,
            contentType,
            status: "pending",
            uploadedBy: user.id,
            countsFor: user.id,
            teamId,
            sample: "loading",
          });
          await assertRoom(tx, options, { userId: user.id, adding: size, reader: "self" });
        });
      } catch (e) {
        if (pgError(e)?.constraint === "uploads_sample_key") throw sampleExists();
        throw e;
      }
      let job: JobRow;
      try {
        await storage.put(storageKey, body, { contentType });
        const head = await storage.head(storageKey);
        if (head?.size !== size) {
          throw new Error(`Storage has ${head?.size ?? "no"} bytes of a file of ${size}.`);
        }
        job = await transact(db, async (tx) => {
          await may(tx);
          const done = await markUploaded(tx, id);
          if (!done) throw notPending(await load(id));
          return recordLoad(tx, jobs, done, {
            kind: "vector",
            replace: undefined,
            keepRowRules: false,
            sourceSrid: undefined,
            createdBy: user.id,
          });
        });
      } catch (e) {
        await discard(id);
        throw e;
      }
      // After commit (D-061). A failure is recorded on the job.
      await jobs.enqueue(job);
    },

    discard,

    async abortAbandoned({ olderThanMs, signal }) {
      const abandoned = and(
        eq(schema.uploads.status, "pending"),
        or(
          sql`${schema.uploads.updatedAt} < ${age(olderThanMs)}`,
          sql`${schema.uploads.createdAt} < ${age(PENDING_AT_MOST_MS)}`,
        ),
      );
      const found = await db
        .select({ id: schema.uploads.id })
        .from(schema.uploads)
        .where(abandoned)
        .orderBy(schema.uploads.updatedAt);
      let count = 0;
      for (const { id } of found) {
        if (signal?.aborted) break;
        try {
          const aborted = await storageTransaction(async (tx) => {
            // Checked again under the lock: it may have been completed or touched since.
            const [upload] = await tx
              .select()
              .from(schema.uploads)
              .where(and(eq(schema.uploads.id, id), abandoned))
              .for("update", { skipLocked: true });
            if (!upload) return false;
            await abortLocked(tx, upload);
            return true;
          });
          if (aborted) {
            count++;
            log(`Aborted abandoned upload ${id}.`);
          }
        } catch (e) {
          log(`Could not abort abandoned upload ${id}; it is tried again later: ${reason(e)}`);
        }
      }
      return count;
    },

    async deleteLateFiles({ signal } = {}) {
      const age = (ms: number) => sql`now() - make_interval(secs => ${ms / 1000}::float8)`;
      await db.delete(schema.uploads).where(
        and(
          eq(schema.uploads.status, "aborted"),
          // Nobody's any more (D-197). The zip of an import is the worker's to forget.
          isNull(schema.uploads.teamId),
          isNull(schema.uploads.uploadedBy),
          eq(schema.uploads.forAttachments, false),
          sql`${schema.uploads.updatedAt} < ${age(LATE_FILE_WINDOW_MS)}`,
        ),
      );
      const found = await db
        .select({ id: schema.uploads.id, storageKey: schema.uploads.storageKey })
        .from(schema.uploads)
        .where(
          and(
            eq(schema.uploads.status, "aborted"),
            sql`${schema.uploads.updatedAt} < ${age(UPLOAD_URLS_EXPIRED_MS)}`,
            sql`${schema.uploads.updatedAt} > ${age(LATE_FILE_WINDOW_MS)}`,
          ),
        )
        .orderBy(schema.uploads.updatedAt);
      const inWindow = new Set(found.map((u) => u.id));
      for (const id of lateDeletes.keys()) if (!inWindow.has(id)) lateDeletes.delete(id);
      let count = await cleanAddresses(db, storage, { signal, log });
      for (const { id, storageKey } of found) {
        if (signal?.aborted) break;
        const done = lateDeletes.get(id) ?? 0;
        if (done >= LATE_FILE_DELETES) continue;
        try {
          // No lock: an aborted upload never comes back, and its key is its own.
          await storage.delete(storageKey);
          lateDeletes.set(id, done + 1);
          count++;
        } catch (e) {
          log(`Could not delete late files of upload ${id}; it is tried again later: ${reason(e)}`);
        }
      }
      return count;
    },

    delete: (id, user, options) => deleteUpload(id, user, options),

    async checkUnused(id, exceptLayer, user) {
      const upload = await load(id);
      const { isAdmin, publisher, teamIds } = await transact(db, (tx) => uploadRights(tx, user));
      // They manage the layer, so the file's existence is no news to them.
      if (!isAdmin && !(publisher && upload.teamId !== null && teamIds.has(upload.teamId))) {
        throw new ApiError(
          403,
          "not_in_team",
          "The uploaded file belongs to none of your teams, so only an admin can delete it.",
        );
      }
      await refuseInUse(db, upload.id, user, exceptLayer);
      return toJson(db, upload);
    },

    async tryDelete(id, user) {
      try {
        await deleteUpload(id, user);
        return true;
      } catch (e) {
        log(`Could not delete upload ${id} with its layer; the file is kept: ${reason(e)}`);
        return false;
      }
    },

    async tidyScheduled(layerId, currentId, signal) {
      const u = schema.uploads;
      const older = await db
        .select({
          id: u.id,
          loaded: sql<boolean>`exists (select 1 from ${schema.jobs} j
            where j.upload_id = ${u}.id and j.status = 'succeeded'
              and j.type = any(${sql.param(REPLACE_JOB_TYPES)}::text[]))`,
        })
        .from(u)
        .where(
          and(
            eq(u.scheduleLayerId, layerId),
            // A run that has begun since is no concern of this one.
            sql`${u.createdAt} < (select c.created_at from ${u} c where c.id = ${currentId}::uuid)`,
            // Those have no file; their own passes see to them.
            notInArray(u.status, ["pending", "aborted"]),
          ),
        )
        .orderBy(desc(u.createdAt), desc(u.id));
      const before = older.find((o) => o.loaded)?.id;
      return deleteScheduled(
        older.filter((o) => o.id !== before),
        signal,
      );
    },

    async deleteLeftScheduled({ signal } = {}) {
      const u = schema.uploads;
      const left = await db
        .select({ id: u.id })
        .from(u)
        .where(
          and(
            isNotNull(u.scheduleLayerId),
            notInArray(u.status, ["pending", "aborted"]),
            sql`not exists (select 1 from ${schema.layerSchedules} s
              where s.layer_id = ${u}.schedule_layer_id)`,
            // The delete looks again; this only spares it the attempt.
            sql`not exists (select 1 from ${schema.layers} l where l.upload_id = ${u}.id)`,
            sql`not exists (select 1 from ${schema.jobs} j
              where j.upload_id = ${u}.id and j.status in ('queued', 'running'))`,
          ),
        )
        .orderBy(u.createdAt);
      return deleteScheduled(left, signal);
    },

    async deleteReplaced({ signal } = {}) {
      const replaced = replacedUpload(options.replacedGraceSeconds ?? REPLACED_GRACE_SECONDS);
      // Each delete asks again, which reads the loads again: so many a round at most.
      const found = await db
        .select({ id: schema.uploads.id })
        .from(schema.uploads)
        .where(replaced)
        .orderBy(schema.uploads.createdAt)
        .limit(REPLACED_PER_ROUND);
      return deleteFound(
        found,
        replaced,
        signal,
        (id) => `Deleted upload ${id}: its layer's data has been replaced twice since.`,
      );
    },

    async deleteUnused({ signal } = {}) {
      const u = schema.uploads;
      // Plain SQL: the row's `updated_at` is not for this. Written also without the
      // setting, so that turning it on counts from when a file was last used.
      await db.execute(
        sql`update ${u} set unused_since = null where unused_since is not null and not ${unusedUpload}`,
      );
      await db.execute(
        sql`update ${u} set unused_since = now() where unused_since is null and ${unusedUpload}`,
      );
      // The same for earlier files of living layers, which `deleteReplaced` reads.
      await db.execute(
        sql`update ${u} set earlier_since = null where earlier_since is not null and not ${earlierUpload}`,
      );
      await db.execute(
        sql`update ${u} set earlier_since = now() where earlier_since is null and ${earlierUpload}`,
      );
      const days = options.unusedUploadDays;
      if (!days) return 0;
      // A job of it that ended since, say a retry that failed again, starts the count anew:
      // the row is looked at only every round.
      const due = sql`(${unusedUpload}
        and ${u.unusedSince} < now() - make_interval(days => ${days}::int)
        and not exists (select 1 from ${schema.jobs} rj where rj.upload_id = ${outer(u.id)}
          and rj.type <> 'drop_uploaded_table'
          and rj.updated_at > now() - make_interval(days => ${days}::int)))`;
      const found = await db.select({ id: u.id }).from(u).where(due).orderBy(u.unusedSince);
      return deleteFound(
        found,
        due,
        signal,
        (id) =>
          `Deleted upload ${id}: no layer had used it for ${days === 1 ? "1 day" : `${days} days`}.`,
      );
    },

    async list(filter, user) {
      const where: SQL[] = [eq(schema.uploads.forAttachments, false)];
      if (!user.isAdmin) {
        where.push(
          inArray(
            schema.uploads.teamId,
            db
              .select({ id: schema.teamMembers.teamId })
              .from(schema.teamMembers)
              .where(eq(schema.teamMembers.userId, user.id)),
          ),
        );
      }
      if (filter.status?.length) where.push(inArray(schema.uploads.status, [...filter.status]));
      if (filter.q) where.push(sql`${schema.uploads.filename} ilike ${containsPattern(filter.q)}`);
      if (filter.unused !== undefined) {
        where.push(filter.unused ? unusedUpload : sql`not ${unusedUpload}`);
      }
      const condition = and(...where);
      const sort = filter.sort ?? { field: "created", descending: true };
      const column = {
        created: schema.uploads.createdAt,
        filename: schema.uploads.filename,
        size: schema.uploads.size,
        status: schema.uploads.status,
      }[sort.field];
      const [rows, [counted]] = await Promise.all([
        db
          .select({
            upload: schema.uploads,
            team: { id: schema.teams.id, name: schema.teams.name },
            ...shown(user),
          })
          .from(schema.uploads)
          .leftJoin(schema.teams, eq(schema.teams.id, schema.uploads.teamId))
          .where(condition)
          .orderBy(
            sort.descending ? desc(column) : column,
            sort.descending ? desc(schema.uploads.id) : schema.uploads.id,
          )
          .limit(filter.limit ?? DEFAULT_LIST_LIMIT)
          .offset(filter.offset ?? 0),
        db
          .select({
            total: count(),
            // An aborted upload has no file.
            totalSize: sql<number>`coalesce(sum(${schema.uploads.size})
              filter (where ${schema.uploads.status} <> 'aborted'), 0)::float8`,
            ownSize: sql<number>`coalesce(sum(${schema.uploads.size})
              filter (where ${schema.uploads.status} <> 'aborted'
                and ${schema.uploads.countsFor} is not distinct from ${user.id}::uuid), 0)::float8`,
          })
          .from(schema.uploads)
          .where(condition),
      ]);
      const layers = await layersOf(
        rows.map(({ upload, inUse }) => ({ id: upload.id, status: upload.status, inUse })),
        user,
      );
      return {
        uploads: rows.map(({ upload, team, ...can }) => ({
          ...uploadToJson(upload, team),
          ...can,
          ...(layers.get(upload.id) ?? NO_LAYERS),
        })),
        total: counted?.total ?? 0,
        totalSize: counted?.totalSize ?? 0,
        ownSize: counted?.ownSize ?? 0,
      };
    },

    async get(id, user) {
      await transact(db, (tx) => check(tx, id, user, "read"));
      const upload = await load(id);
      const { isAdmin, id: userId } = user;
      const [[can], jobRows, layers] = await Promise.all([
        db.select(shown(user)).from(schema.uploads).where(eq(schema.uploads.id, id)),
        db
          .select()
          .from(schema.jobs)
          .where(and(eq(schema.jobs.uploadId, id), visibleJobs(user)))
          .orderBy(desc(schema.jobs.createdAt)),
        db
          .select({ id: schema.layers.id, slug: schema.layers.slug, title: schema.layers.title })
          .from(schema.layers)
          .where(
            and(
              eq(schema.layers.uploadId, id),
              isAdmin ? undefined : readsLayerSql(schema.layers.id, userId),
            ),
          )
          .orderBy(schema.layers.createdAt),
      ]);
      const shownAs = can ?? { canDownload: false, inUse: null, mine: false };
      const of = await layersOf([{ id, status: upload.status, inUse: shownAs.inUse }], user);
      return {
        upload: { ...(await toJson(db, upload)), ...shownAs, ...(of.get(id) ?? NO_LAYERS) },
        jobs: jobRows.map((j) => jobToJson(j, user)),
        layers,
      };
    },
  };
}
