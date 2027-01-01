/** What a recipe's result may take, and trying its first run again (D-253). */
import { recipeLayers } from "@karta/job-types/recipe";
import type * as schema from "../db/schema.js";
import { ApiError } from "../errors.js";
import { isMakingLayer } from "../jobs/loads.js";
import type { DbOrTx } from "../jobs/service.js";
import { assertUploadTeam, uploadRights } from "../uploads/access.js";
import {
  installationRefusal,
  limitOf,
  type Reader,
  refusal,
  roomsOf,
  type StorageLimit,
} from "../uploads/limit.js";
import { madeTooOften, OFTEN_MINUTES } from "./made.js";
import { assertValid, chainProblem, judge } from "./rights.js";

/**
 * Whether another run has the room that is left already: someone with a storage limit has
 * one unfinished run at a time, or each would get all of it as its `max_bytes`. Before
 * `bytesLeft`, and after the locks on the layers.
 */
export async function mustWait(
  tx: DbOrTx,
  storage: StorageLimit,
  userId: string,
): Promise<boolean> {
  return (await limitOf(tx, userId, storage)) !== undefined && (await isMakingLayer(tx, userId));
}

/** 409 made_too_often when the layer was made again several times just now. */
export async function refuseTooOften(tx: DbOrTx, layerId: string): Promise<void> {
  if (!(await madeTooOften(tx, layerId))) return;
  throw new ApiError(
    409,
    "made_too_often",
    `This layer was made again several times in the last ${OFTEN_MINUTES} minutes. Wait some minutes, then try again.`,
  );
}

/** 409 too_many_loads for a person who asks for a run while another one has the room. */
export async function refuseSecondRun(
  tx: DbOrTx,
  storage: StorageLimit,
  userId: string,
): Promise<void> {
  if (!(await mustWait(tx, storage, userId))) return;
  throw new ApiError(
    409,
    "too_many_loads",
    "One layer is being made for you already, the most for one person at a time. Try again when it is finished, or cancel its job.",
  );
}

/** What a run's payload says of the room it has: nothing without a limit. */
export interface RoomFields {
  max_bytes?: number;
  /** Only when it is the installation's limit that leaves less (D-263). */
  max_bytes_of?: "installation";
}

/**
 * The most bytes that a layer made for this person may take, for the job's payload: what is
 * left of their storage limit and of the installation's (D-263), and what the layer takes
 * now. Empty without a limit; 409 storage_limit or installation_storage_limit when nothing
 * is left.
 */
export async function roomFields(
  tx: DbOrTx,
  storage: StorageLimit,
  userId: string,
  reader: Reader,
  current: Pick<typeof schema.recipes.$inferSelect, "ownerId" | "bytes"> | undefined,
): Promise<RoomFields> {
  const rooms = await roomsOf(tx, storage, userId);
  if (!rooms) return {};
  let left = Infinity;
  let ofInstallation = false;
  if (rooms.person) {
    const used = rooms.person.used - (current?.ownerId === userId ? current.bytes : 0);
    const full = refusal({ ...rooms.person, used: used + 1 }, 1, reader);
    if (full) throw full;
    left = rooms.person.limit - used;
  }
  if (rooms.installation) {
    // Whoever it counts for, the installation holds it.
    const used = rooms.installation.used - (current?.bytes ?? 0);
    const full = installationRefusal({ ...rooms.installation, used: used + 1 }, 1, reader, "data");
    if (full) throw full;
    ofInstallation = rooms.installation.limit - used < left;
    left = Math.min(left, rooms.installation.limit - used);
  }
  return {
    max_bytes: Math.max(0, Math.floor(left)),
    ...(ofInstallation ? { max_bytes_of: "installation" as const } : {}),
  };
}

/** The same as a number; undefined without a limit. */
export async function bytesLeft(
  ...args: Parameters<typeof roomFields>
): Promise<number | undefined> {
  return (await roomFields(...args)).max_bytes;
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
  const { max_bytes: _, max_bytes_of: __, ...rest } = payload as Record<string, unknown>;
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
  await refuseSecondRun(tx, storage, ownerId);
  return { ...rest, ...(await roomFields(tx, storage, ownerId, "self", undefined)) };
}
