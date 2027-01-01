/**
 * Uploads: files that people or the server send to storage, each with a record that says
 * how far it is and whose it is. A job loads it into a layer.
 *
 * The parts are beside it: files.ts (formats, names, sizes), rows.ts (the record),
 * access.ts (who may), loads.ts (replacing a layer's data, and the job), send.ts,
 * receive.ts, abort.ts, delete.ts, clean-up.ts, list.ts, limit.ts (how much one may
 * store), addresses.ts, unused.ts and types.ts.
 */
import type { Db } from "../db/client.js";
import type { JobService } from "../jobs/service.js";
import { createSemaphore } from "../semaphore.js";
import type { Storage } from "../storage/types.js";
import { createUploadAborts } from "./abort.js";
import { createUploadCleanUp } from "./clean-up.js";
import { createUploadDeletes } from "./delete.js";
import {
  MULTIPART_THRESHOLD,
  PART_SIZE,
  RASTER_EXTENSIONS,
  UPLOAD_EXTENSIONS,
  VECTOR_EXTENSIONS,
} from "./files.js";
import { createUploadReads } from "./list.js";
import { createUploadReceiving } from "./receive.js";
import { createUploadSending } from "./send.js";
import type { UploadDeps, UploadOptions, UploadService, UploadSettings } from "./types.js";

export {
  cleanFilename,
  extensionOf,
  MAX_PARTS_PER_CALL,
  MULTIPART_THRESHOLD,
  PART_SIZE,
  partSizeFor,
  planUpload,
  RASTER_EXTENSIONS,
  UPLOAD_EXTENSIONS,
  UPLOAD_URL_LIFETIME,
  UPLOAD_URLS_EXPIRED_MS,
  uploadKind,
  VECTOR_EXTENSIONS,
} from "./files.js";
export { checkReplace, checkSourceSrid, REPLACE_JOB_TYPES } from "./loads.js";
export { sampleExists } from "./receive.js";
export { uploadToJson } from "./rows.js";
export * from "./types.js";

/**
 * Transactions that wait for storage, at a time. Each holds a connection of the
 * pool's 10, for as long as storage takes to answer.
 */
const STORAGE_TRANSACTIONS = 2;

export function createUploadService(
  db: Db,
  storage: Storage,
  jobs: JobService,
  options: UploadOptions,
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

  const slot = createSemaphore(STORAGE_TRANSACTIONS);
  /** A transaction that calls storage: waits for a slot before it takes a connection. */
  const storageTransaction: Db["transaction"] = (work, config) =>
    slot(() => db.transaction(work, config));
  const deps: UploadDeps = { db, storage, jobs, options, settings, log, storageTransaction };

  return {
    settings: () => ({
      ...settings,
      extensions: [...settings.extensions],
      vectorExtensions: [...settings.vectorExtensions],
      rasterExtensions: [...settings.rasterExtensions],
    }),

    ...createUploadSending(deps),
    ...createUploadReceiving(deps),
    ...createUploadAborts(deps),
    ...createUploadDeletes(deps),
    ...createUploadCleanUp(deps),
    ...createUploadReads(deps),
  };
}
