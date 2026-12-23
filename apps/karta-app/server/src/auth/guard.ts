import { and, eq } from "drizzle-orm";
import { createMiddleware } from "hono/factory";
import type { AuditNote } from "../audit/trail.js";
import type { Db } from "../db/client.js";
import * as schema from "../db/schema.js";
import { errorJson } from "../errors.js";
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

/**
 * `audit`: what a handler says about its change for the audit log, or false to
 * leave it out (D-145; see audit/trail.ts).
 */
export type AuthEnv = { Variables: { user: CurrentUser; audit?: AuditNote | false } };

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

const ID = "[^/]+";
const route = (method: string, path: string) => ({ method, path: new RegExp(`^/api${path}$`) });

/**
 * Changes open to any signed-in user (D-085). Each route checks the rest:
 * that the key or map is the user's own, and that a map stays private.
 * Exchanging a session for a tile token (D-044) changes nothing in the catalog.
 */
const OPEN_CHANGES = [
  route("POST", "/tile-tokens"),
  route("PATCH", "/me"),
  route("POST", "/api-keys"),
  route("POST", `/api-keys/${ID}/revoke`),
  route("POST", "/maps"),
  route("PUT", `/maps/${ID}`),
  route("PATCH", `/maps/${ID}`),
  route("DELETE", `/maps/${ID}`),
  route("POST", `/maps/${ID}/duplicate`),
  // Sharing with roles (D-133): the service lets an owner share only what the role reads.
  route("PUT", `/maps/${ID}/roles/${ID}`),
  route("DELETE", `/maps/${ID}/roles/${ID}`),
  // A map's thumbnail (D-123): the service checks the map as for an edit.
  route("PUT", `/maps/${ID}/thumbnail`),
  // Exports (D-099, D-100): the service checks the layer and that an export is one's own.
  route("POST", `/layers/${ID}/exports`),
  route("POST", `/layers/${ID}/exports/estimate`),
  route("POST", `/exports/${ID}/cancel`),
  route("DELETE", `/exports/${ID}`),
  // Feature edits (D-125): the edit service checks the write permission.
  route("POST", `/layers/${ID}/items`),
  route("PATCH", `/layers/${ID}/items/${ID}`),
  route("DELETE", `/layers/${ID}/items/${ID}`),
];

/**
 * Reads only admins may make (D-085): jobs, uploads, a layer's cache, builds,
 * files (D-116), permissions and maps, registration sources, attribute statistics (unfiltered
 * by row rules), feature settings (D-089), the original upload (D-101), the
 * edit log (D-128), users and roles.
 */
const ADMIN_READS = [
  /^\/api\/(jobs|uploads|users|roles|sources|settings)(\/|$)/,
  // The original upload (D-101) may hold attributes that were never registered.
  new RegExp(
    `^/api/layers/${ID}/(cache|builds|files|permissions|maps|attributes|feature-settings|upload|edits)(/|$)`,
  ),
];

/** Requires a signed-in, active user; answers 401 otherwise. */
export const requireUser = (resolveUser: ResolveUser) =>
  createMiddleware<AuthEnv>(async (c, next) => {
    const user = await resolveUser(c.req.raw.headers);
    if (!user) return c.json(errorJson("unauthenticated", "Sign in first: no valid session."), 401);
    c.set("user", user);
    await next();
  });

/** Whether a non-admin may make this request at all; the route may still refuse it. */
export function openToAnyUser(method: string, path: string): boolean {
  if (SAFE_METHODS.has(method)) return !ADMIN_READS.some((r) => r.test(path));
  return OPEN_CHANGES.some((r) => r.method === method && r.path.test(path));
}

/**
 * Who may change what (D-085): a non-admin may make only the changes in
 * OPEN_CHANGES, and none of the reads in ADMIN_READS; everything else needs
 * an admin (403 admin_required). Cross-site requests that change anything are
 * refused: the session cookie is SameSite=Lax, and an Origin other than the
 * app's is rejected here as well.
 */
export const guardApi = (publicAppUrl: string) =>
  createMiddleware<AuthEnv>(async (c, next) => {
    if (!SAFE_METHODS.has(c.req.method)) {
      const origin = c.req.header("origin");
      if (origin !== undefined && origin !== publicAppUrl) {
        return c.json(
          errorJson(
            "cross_origin_request_refused",
            "Changes are accepted only from the app's own origin.",
          ),
          403,
        );
      }
    }
    if (!c.var.user.isAdmin && !openToAnyUser(c.req.method, c.req.path)) {
      return c.json(errorJson("admin_required", "Only admins can do this."), 403);
    }
    await next();
  });

/** For route groups that are admin-only as a whole, reads included. */
export const adminOnly = createMiddleware<AuthEnv>(async (c, next) => {
  if (!c.var.user.isAdmin) {
    return c.json(errorJson("admin_required", "Only admins can do this."), 403);
  }
  await next();
});
