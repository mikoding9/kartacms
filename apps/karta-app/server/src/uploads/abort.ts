/** Giving up an upload before it is loaded: its file goes, its record stays as aborted. */
import { and, eq } from "drizzle-orm";
import * as schema from "../db/schema.js";
import { ApiError } from "../errors.js";
import type { DbOrTx } from "../jobs/service.js";
import { reason } from "../reason.js";
import type { Storage } from "../storage/types.js";
import { check, lock, notPending, toJson } from "./rows.js";
import type { UploadDeps, UploadRow, UploadService } from "./types.js";

/**
 * Deletes everything storage has of an upload. The object goes even after an
 * abort: a multipart upload that completed but whose job was refused is a
 * single object by now. Both are harmless when there is nothing.
 */
export async function deleteStored(storage: Storage, upload: UploadRow): Promise<void> {
  if (upload.multipartUploadId) {
    await storage.abortMultipartUpload(upload.storageKey, upload.multipartUploadId);
  }
  await storage.delete(upload.storageKey);
}

/** Aborts an upload locked by `tx`. Storage first: if it fails, the row stays pending. */
export async function abortLocked(
  tx: DbOrTx,
  storage: Storage,
  upload: UploadRow,
): Promise<UploadRow> {
  await deleteStored(storage, upload);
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

export async function discard(
  { storage, log, storageTransaction }: UploadDeps,
  id: string,
): Promise<void> {
  try {
    await storageTransaction(async (tx) => {
      const upload = await lock(tx, id);
      if (upload.status === "pending") await abortLocked(tx, storage, upload);
    });
  } catch (e) {
    // Still pending: the abandoned-upload pass takes it (D-155).
    log(`Could not give up upload ${id}; it is tried again later: ${reason(e)}`);
  }
}

/** The methods of the upload service that give up one upload. */
export function createUploadAborts(
  deps: UploadDeps,
): Pick<UploadService, "abort" | "dropZip" | "discard"> {
  const { storage, log, storageTransaction } = deps;

  return {
    async abort(id, user, { within } = {}) {
      return storageTransaction(async (tx) => {
        const assert = await check(tx, id, user, "abort");
        const upload = await lock(tx, id);
        assert(upload);
        if (upload.status !== "pending") throw notPending(upload);
        await within?.(tx, upload);
        return toJson(tx, await abortLocked(tx, storage, upload));
      });
    },

    async dropZip(id) {
      try {
        await storageTransaction(async (tx) => {
          const upload = await lock(tx, id);
          if (upload.status !== "aborted") await abortLocked(tx, storage, upload);
        });
      } catch (e) {
        // The worker deletes it too, when an import it was at work on ends.
        if (e instanceof ApiError && e.code === "upload_not_found") return;
        log(`Could not delete the zip of upload ${id}; the clean-up will: ${reason(e)}`);
      }
    },

    discard: (id) => discard(deps, id),
  };
}
