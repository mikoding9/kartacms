/** What a new password ends, whichever way it was set (D-172, D-223). */
import { and, eq, isNull, sql } from "drizzle-orm";
import { notifyCatalog } from "../catalog/notify.js";
import type { Db } from "../db/client.js";
import * as schema from "../db/schema.js";

/** When the new password is the temporary one that had to be replaced (D-259). */
export const SAME_PASSWORD = {
  code: "password_unchanged",
  message: "This is the password you were given. Choose another, which only you know.",
} as const;

type Tx = Db | Parameters<Parameters<Db["transaction"]>[0]>[0];

/**
 * Signs the person out everywhere and stops their keys that write: whoever had
 * the account may have made one. Call it with the person's row locked `for
 * update`: a session that starts meanwhile waits for that lock, so it is either
 * deleted here or finds the new password when it looks (auth.ts).
 */
export async function endAccess(tx: Tx, userId: string): Promise<void> {
  await tx.delete(schema.sessions).where(eq(schema.sessions.userId, userId));
  const keys = await tx
    .update(schema.apiKeys)
    .set({ revokedAt: sql`now()`, updatedAt: new Date() })
    .where(
      and(
        eq(schema.apiKeys.userId, userId),
        eq(schema.apiKeys.access, "write"),
        isNull(schema.apiKeys.revokedAt),
      ),
    )
    .returning({ id: schema.apiKeys.id });
  for (const { id } of keys) {
    await notifyCatalog(tx, { entity: "api_key", id, action: "update" });
  }
}
