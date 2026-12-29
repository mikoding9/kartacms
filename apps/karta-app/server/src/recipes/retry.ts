/** What a recipe's result may take, and trying its first run again (D-253). */
import { recipeLayers } from "@karta/job-types/recipe";
import type * as schema from "../db/schema.js";
import { ApiError } from "../errors.js";
import type { DbOrTx } from "../jobs/service.js";
import { assertUploadTeam, uploadRights } from "../uploads/access.js";
import { type Reader, refusal, roomOf, type StorageLimit } from "../uploads/limit.js";
import { assertValid, chainProblem, judge } from "./rights.js";

/**
 * The most bytes that a layer made for this person may take: what is left of their storage
 * limit, and what the layer takes now. Undefined without a limit; 409 storage_limit when
 * nothing is left.
 */
export async function bytesLeft(
  tx: DbOrTx,
  storage: StorageLimit,
  userId: string,
  reader: Reader,
  current: Pick<typeof schema.recipes.$inferSelect, "ownerId" | "bytes"> | undefined,
): Promise<number | undefined> {
  const room = await roomOf(tx, storage, userId);
  if (!room) return undefined;
  const own = current?.ownerId === userId ? current.bytes : 0;
  const used = room.used - own;
  const full = refusal({ ...room, used: used + 1 }, 1, reader);
  if (full) throw full;
  return Math.max(0, Math.floor(room.limit - used));
}

/**
 * The payload of a job that made no layer yet, for another try: its owner must still have
 * every right it needs, and there may be more or less room than before.
 */
export async function payloadAgain(
  tx: DbOrTx,
  storage: StorageLimit,
  payload: unknown,
): Promise<Record<string, unknown>> {
  const { max_bytes: _, ...rest } = payload as Record<string, unknown>;
  const { owner_id: ownerId, team_id: teamId, recipe } = rest;
  if (typeof ownerId !== "string") {
    throw new ApiError(409, "job_not_retryable", "Make the layer again instead.");
  }
  const rights = await uploadRights(tx, { id: ownerId });
  await assertUploadTeam(tx, rights, typeof teamId === "string" ? teamId : null);
  const judged = await judge(tx, rights, recipe, { lock: true });
  assertValid(judged.problems);
  const chain = await chainProblem(tx, recipeLayers(recipe), undefined);
  if (chain) assertValid([chain]);
  const maxBytes = await bytesLeft(tx, storage, ownerId, "self", undefined);
  return { ...rest, ...(maxBytes !== undefined ? { max_bytes: maxBytes } : {}) };
}
