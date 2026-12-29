import { sql } from "drizzle-orm";
import type { Db } from "../db/client.js";
import * as schema from "../db/schema.js";
import type { Auth } from "./auth.js";

/** Advisory lock held while checking for and creating the first admin. */
const FIRST_ADMIN_LOCK_KEY = "7461870135";

export type FirstAdminResult = "created" | "users-exist" | "not-configured";

/**
 * Creates the first admin from the environment, only if no user exists
 * (D-045). Replicas starting together take turns on an advisory lock, so
 * exactly one of them creates the account.
 */
export async function ensureFirstAdmin(
  auth: Auth,
  db: Db,
  /** `temporary`: they must choose their own password at their first sign-in (D-259). */
  admin: { email: string; password: string; temporary?: boolean | undefined } | undefined,
): Promise<FirstAdminResult> {
  // All of it on one connection: the pool may have no second one (D-223).
  return db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(${FIRST_ADMIN_LOCK_KEY}::bigint)`);
    const [{ count } = { count: 0 }] = await tx
      .select({ count: sql<number>`count(*)::int` })
      .from(schema.users);
    if (count > 0) return "users-exist";
    if (!admin) return "not-configured";

    const ctx = await auth.$context;
    const passwordHash = await ctx.password.hash(admin.password);
    // User and credential account together: never a user without a password.
    const [user] = await tx
      .insert(schema.users)
      .values({
        name: "Administrator",
        email: admin.email,
        emailVerified: true,
        role: "admin",
        mustChangePassword: admin.temporary === true,
      })
      .returning({ id: schema.users.id });
    if (!user) throw new Error("Creating the first admin returned no row.");
    await tx.insert(schema.accounts).values({
      userId: user.id,
      // better-auth's email-and-password provider.
      providerId: "credential",
      accountId: user.id,
      password: passwordHash,
    });
    return "created";
  });
}
