import { and, eq } from "drizzle-orm";
import { createMiddleware } from "hono/factory";
import type { Db } from "../db/client.js";
import * as schema from "../db/schema.js";
import type { Auth } from "./auth.js";

export interface CurrentUser {
  id: string;
  email: string;
  name: string;
  roleId: string;
  roleName: string;
  isAdmin: boolean;
}

/** Turns request headers into the signed-in user, or null. */
export type ResolveUser = (headers: Headers) => Promise<CurrentUser | null>;

export type AuthEnv = { Variables: { user: CurrentUser } };

/**
 * Resolves the session cookie (better-auth) and the user's role. A disabled
 * user resolves to null, so their existing sessions stop working at once.
 * Used on /api only: sessions never go on the tile path (D-044).
 */
export function sessionResolver(auth: Auth, db: Db): ResolveUser {
  return async (headers) => {
    const session = await auth.api.getSession({ headers });
    if (!session) return null;
    const [row] = await db
      .select({
        id: schema.users.id,
        email: schema.users.email,
        name: schema.users.name,
        roleId: schema.roles.id,
        roleName: schema.roles.name,
        isAdmin: schema.roles.isAdmin,
      })
      .from(schema.users)
      .innerJoin(schema.roles, eq(schema.users.roleId, schema.roles.id))
      .where(and(eq(schema.users.id, session.user.id), eq(schema.users.status, "active")));
    return row ?? null;
  };
}

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

/**
 * Changes open to any signed-in user, not only admins: exchanging one's own
 * session for a tile token (D-044) changes nothing in the catalog.
 */
const OPEN_TO_ANY_USER = new Set(["POST /api/tile-tokens"]);

/** Requires a signed-in, active user; answers 401 otherwise. */
export const requireUser = (resolveUser: ResolveUser) =>
  createMiddleware<AuthEnv>(async (c, next) => {
    const user = await resolveUser(c.req.raw.headers);
    if (!user) return c.json({ error: "unauthenticated" }, 401);
    c.set("user", user);
    await next();
  });

/**
 * Every /api route that changes anything requires an admin (D-045, Milestone 1).
 * Cross-site requests that change anything are refused: the session cookie is
 * SameSite=Lax, and an Origin other than the app's is rejected here as well.
 */
export const requireAdminForChanges = (publicAppUrl: string) =>
  createMiddleware<AuthEnv>(async (c, next) => {
    if (SAFE_METHODS.has(c.req.method)) return next();
    const origin = c.req.header("origin");
    if (origin !== undefined && origin !== publicAppUrl) {
      return c.json({ error: "cross_origin_request_refused" }, 403);
    }
    if (OPEN_TO_ANY_USER.has(`${c.req.method} ${c.req.path}`)) return next();
    if (!c.var.user.isAdmin) return c.json({ error: "admin_required" }, 403);
    await next();
  });
