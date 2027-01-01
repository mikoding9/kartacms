/**
 * The record of an upload: reading it, asking what a person may do with it (access.ts),
 * locking it, and its change from pending to uploaded.
 */
import { and, eq } from "drizzle-orm";
import type { Db } from "../db/client.js";
import * as schema from "../db/schema.js";
import { ApiError } from "../errors.js";
import type { DbOrTx } from "../jobs/service.js";
import { assertManages } from "../permissions/manage.js";
import { personRef } from "../users/names.js";
import { assertUpload, type UploadUser, uploadNotFound, uploadRights } from "./access.js";
import { type UploadJson, type UploadRow, UUID } from "./types.js";

export function notPending(upload: UploadRow): ApiError {
  return new ApiError(
    409,
    "upload_not_pending",
    "This file has arrived already, or its upload was stopped. Reload the page to see which.",
    { status: upload.status },
  );
}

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

export async function load(db: Db, id: string): Promise<UploadRow> {
  const [upload] = UUID.test(id)
    ? await db.select().from(schema.uploads).where(eq(schema.uploads.id, id))
    : [];
  if (!upload) throw uploadNotFound(id);
  return upload;
}

export async function toJson(tx: DbOrTx, upload: UploadRow): Promise<UploadJson> {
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
export async function check(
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

/** Locks the upload's row for the rest of the transaction. */
export async function lock(tx: DbOrTx, id: string): Promise<UploadRow> {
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
export async function touch(db: Db, id: string): Promise<void> {
  const touched = await db
    .update(schema.uploads)
    .set({ updatedAt: new Date() })
    .where(and(eq(schema.uploads.id, id), eq(schema.uploads.status, "pending")))
    .returning({ id: schema.uploads.id });
  if (touched.length === 0) throw notPending(await load(db, id));
}

/** Marks a stored upload as sent; undefined when it is no longer pending. */
export async function markUploaded(tx: DbOrTx, id: string): Promise<UploadRow | undefined> {
  const [done] = await tx
    .update(schema.uploads)
    .set({ status: "uploaded", multipartUploadId: null, error: null })
    .where(and(eq(schema.uploads.id, id), eq(schema.uploads.status, "pending")))
    .returning();
  return done;
}
