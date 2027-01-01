/**
 * What the upload service takes and gives. service.ts gives all of it out again: other
 * folders import it from there.
 */
import type { Db } from "../db/client.js";
import * as schema from "../db/schema.js";
import type { DbOrTx, JobJson, JobRow, JobService } from "../jobs/service.js";
import type { Sort } from "../routes/list-query.js";
import type { Storage, UploadedPart } from "../storage/types.js";
import type { PersonRef } from "../users/names.js";
import type { UploadUser } from "./access.js";
import type { StorageLimit } from "./limit.js";

export type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];
export type UploadRow = typeof schema.uploads.$inferSelect;
/** A reference to a layer (D-111): the rest is at `GET /api/layers/:id`. */
export interface LayerRef {
  id: string;
  slug: string;
  title: string;
}

export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** What an upload is processed as: vector ingest, or a raster build (D-106). */
export type UploadKind = "vector" | "raster";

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

export type UploadOptions = {
  maxBytes: number;
  /**
   * How long an earlier file of replaced data stays after it left the two that are kept
   * (D-258): KARTA_BUILD_GRACE_PERIOD, a day when undefined.
   */
  replacedGraceSeconds?: number | undefined;
  /** KARTA_UNUSED_UPLOAD_DAYS (D-258); undefined or 0: such files are kept. */
  unusedUploadDays?: number | undefined;
  log?: (message: string) => void;
} & StorageLimit;

/** What `createUploadService` hands to the files beside it. */
export interface UploadDeps {
  db: Db;
  storage: Storage;
  jobs: JobService;
  options: UploadOptions;
  settings: UploadSettings;
  log: (message: string) => void;
  /** A transaction that calls storage: waits for a slot before it takes a connection. */
  storageTransaction: Db["transaction"];
}
