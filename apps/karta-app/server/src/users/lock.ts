import { and, asc, eq, inArray } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { rolesWith } from "../auth/roles.js";
import type { Db } from "../db/client.js";
import * as schema from "../db/schema.js";

type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

/**
 * Locks the active admins' rows, in id order, then the target's row; every
 * change of a user takes them in this order, so two changes cannot deadlock,
 * and two demotions cannot both leave the other as the last admin. A row
 * changed by a concurrent transaction is rechecked once that one commits.
 * Callers go on with `target.id`, never with the id they were given.
 */
export async function lockUser(tx: Tx, id: string) {
  // An alias: Postgres wants `for update of` an unqualified name.
  const u = alias(schema.users, "u");
  const admins = await tx
    .select({ id: u.id })
    .from(u)
    .where(and(inArray(u.role, rolesWith("administer")), eq(u.status, "active")))
    .orderBy(asc(u.id))
    .for("update", { of: u });
  const [target] = await tx
    .select({ id: u.id, name: u.name, email: u.email, role: u.role, status: u.status })
    .from(u)
    .where(eq(u.id, id))
    .for("update", { of: u });
  // By the row's own id: the given one may be in upper case.
  return target && { target, otherAdmins: admins.filter((a) => a.id !== target.id).length };
}
