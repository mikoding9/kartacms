import { eq, sql } from "drizzle-orm";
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
  admin: { email: string; password: string } | undefined,
): Promise<FirstAdminResult> {
  const lockClient = await db.$client.connect();
  try {
    await lockClient.query("select pg_advisory_lock($1)", [FIRST_ADMIN_LOCK_KEY]);
    const [{ count } = { count: 0 }] = await db
      .select({ count: sql<number>`count(*)::int` })
      .from(schema.users);
    if (count > 0) return "users-exist";
    if (!admin) return "not-configured";

    const [adminRole] = await db
      .select({ id: schema.roles.id })
      .from(schema.roles)
      .where(eq(schema.roles.isAdmin, true))
      .orderBy(schema.roles.createdAt)
      .limit(1);
    if (!adminRole) throw new Error("No admin role exists; database setup has not run.");

    const ctx = await auth.$context;
    const passwordHash = await ctx.password.hash(admin.password);
    // User and credential account in one transaction: never a user without a password.
    await db.transaction(async (tx) => {
      const [user] = await tx
        .insert(schema.users)
        .values({
          name: "Administrator",
          email: admin.email,
          emailVerified: true,
          roleId: adminRole.id,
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
    });
    return "created";
  } finally {
    await lockClient.query("select pg_advisory_unlock($1)", [FIRST_ADMIN_LOCK_KEY]);
    lockClient.release();
  }
}
