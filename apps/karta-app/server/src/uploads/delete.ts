/** Deleting an upload with its file (D-156), which nothing may use any more. */
import { and, eq, inArray, ne, sql } from "drizzle-orm";
import { transact } from "../db/retry.js";
import * as schema from "../db/schema.js";
import { ApiError } from "../errors.js";
import type { DbOrTx } from "../jobs/service.js";
import { readsLayerSql } from "../permissions/managed.js";
import { reason } from "../reason.js";
import { deleteStored } from "./abort.js";
import { type UploadUser, uploadRights } from "./access.js";
import { UPLOAD_URLS_EXPIRED_MS } from "./files.js";
import { check, load, lock, toJson } from "./rows.js";
import type { LayerRef, UploadDeps, UploadService, Within } from "./types.js";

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
export async function deleteUpload(
  deps: UploadDeps,
  id: string,
  user: UploadUser | null,
  { within }: Within = {},
): Promise<void> {
  const { storage, storageTransaction } = deps;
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
    await deleteStored(storage, upload);
  });
}

/** The methods of the upload service that delete one upload. */
export function createUploadDeletes(
  deps: UploadDeps,
): Pick<UploadService, "delete" | "tryDelete" | "checkUnused"> {
  const { db, log } = deps;

  return {
    delete: (id, user, options) => deleteUpload(deps, id, user, options),

    async tryDelete(id, user) {
      try {
        await deleteUpload(deps, id, user);
        return true;
      } catch (e) {
        log(`Could not delete upload ${id} with its layer; the file is kept: ${reason(e)}`);
        return false;
      }
    },

    async checkUnused(id, exceptLayer, user) {
      const upload = await load(db, id);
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
  };
}
