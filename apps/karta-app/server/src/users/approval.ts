/**
 * The approval of a deletion with the data (D-197): what an admin was shown and
 * agreed to, kept until the deletion is finished. A row of `instance_settings`.
 */
import { eq, sql } from "drizzle-orm";
import * as schema from "../db/schema.js";
import type { DbOrTx } from "../jobs/service.js";

export type Kind = "layers" | "maps" | "files";
export interface Gone {
  count: number;
  names: string[];
}

/** An approved deletion that isn't finished. */
export interface Approval {
  fingerprint: string;
  startedAt: string;
  approved: Record<Kind | "jobs" | "uses" | "open", string[]>;
  /** What has gone so far, over all its requests. */
  gone: Record<Kind, Gone> & { fileBytes: number };
  /** The tables of deleted layers, which the worker drops. */
  tables: string[];
}

const s = schema.instanceSettings;
export const approvalKey = (userId: string) => `person_deletion:${userId}`;

/** Drops the approval: a deletion that stopped halfway goes on only after a fresh look. */
export async function forgetApproval(tx: DbOrTx, userId: string): Promise<void> {
  await tx.delete(s).where(eq(s.key, approvalKey(userId)));
}

/** The approval, locked until the transaction ends. */
export async function readApproval(tx: DbOrTx, userId: string): Promise<Approval | undefined> {
  const [row] = await tx
    .select({ value: s.value })
    .from(s)
    .where(eq(s.key, approvalKey(userId)))
    .for("update");
  return row?.value as unknown as Approval | undefined;
}

export async function writeApproval(tx: DbOrTx, userId: string, approval: Approval): Promise<void> {
  const value = approval as unknown as Record<string, unknown>;
  await tx
    .insert(s)
    .values({ key: approvalKey(userId), value })
    .onConflictDoUpdate({ target: s.key, set: { value, updatedAt: sql`now()` } });
}
