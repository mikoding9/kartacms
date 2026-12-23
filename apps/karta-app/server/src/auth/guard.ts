import { and, eq } from "drizzle-orm";
import { createMiddleware } from "hono/factory";
import type { AuditNote } from "../audit/trail.js";
import type { Db } from "../db/client.js";
import * as schema from "../db/schema.js";
import { errorJson } from "../errors.js";
import { manageRequired } from "../permissions/manage.js";
import type { Auth } from "./auth.js";
import { requirementFor } from "./requirements.js";
import { can, type UserRole } from "./roles.js";
import { teamsOfUser, type UserTeam } from "./teams.js";

export interface CurrentUser {
  id: string;
  email: string;
  name: string;
  /** What they may do (D-165); ask with `can(user, ability)`, never by name. */
  role: UserRole;
  /** `can(user, "administer")`, worked out once when the session is resolved. */
  isAdmin: boolean;
  /** Which layers and maps they work with (D-165), by name. */
  teams: UserTeam[];
}

/** Turns request headers into the signed-in user, or null. */
export type ResolveUser = (headers: Headers) => Promise<CurrentUser | null>;

/**
 * `audit`: what a handler says about its change for the audit log, or false to
 * leave it out (D-145; see audit/trail.ts).
 */
export type AuthEnv = { Variables: { user: CurrentUser; audit?: AuditNote | false } };

/**
 * Resolves the session cookie (better-auth) and the user's role and teams. A disabled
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
        role: schema.users.role,
        teams: teamsOfUser,
      })
      .from(schema.users)
      .where(and(eq(schema.users.id, session.user.id), eq(schema.users.status, "active")));
    return row ? { ...row, isAdmin: can(row, "administer") } : null;
  };
}

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

/** What someone may do with one layer, as the guard asks it (D-171). */
export type LayerRight = "manages" | "reads" | "none";

/** Requires a signed-in, active user; answers 401 otherwise. */
export const requireUser = (resolveUser: ResolveUser) =>
  createMiddleware<AuthEnv>(async (c, next) => {
    const user = await resolveUser(c.req.raw.headers);
    if (!user) return c.json(errorJson("unauthenticated", "Sign in first: no valid session."), 401);
    c.set("user", user);
    await next();
  });

/**
 * Who may call what (D-171): the one place that applies auth/requirements.ts.
 * A route the table doesn't name needs an admin. For `manage` on a layer the
 * person can't read, the answer is 404, as if it did not exist (D-085).
 * `layerRight` says what a non-admin may do with a layer; without it they
 * manage and read none (fail closed). Cross-site requests that change anything
 * are refused: the session cookie is SameSite=Lax, and an Origin other than
 * the app's is rejected here as well.
 */
export const guardApi = (
  publicAppUrl: string,
  layerRight: (user: CurrentUser, layerId: string) => Promise<LayerRight> = async () => "none",
) =>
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
    const user = c.var.user;
    if (user.isAdmin) return next();
    const match = requirementFor(c.req.method, c.req.path);
    const requirement = match?.requirement ?? { need: "admin" };
    switch (requirement.need) {
      case "user":
        return next();
      case "ability":
        if (can(user, requirement.ability)) return next();
        return c.json(errorJson("ability_required", "Your role does not let you do this."), 403);
      case "manage": {
        const id = match?.params[requirement.param] ?? "";
        const right = await layerRight(user, id);
        if (right === "manages") return next();
        if (right === "reads") {
          const { code, message } = manageRequired();
          return c.json(errorJson(code, message), 403);
        }
        return c.json(errorJson("layer_not_found", `No layer with id ${id}.`), 404);
      }
      case "admin":
        return c.json(errorJson("admin_required", "Only admins can do this."), 403);
    }
  });

/** For route groups that are admin-only as a whole, reads included. */
export const adminOnly = createMiddleware<AuthEnv>(async (c, next) => {
  if (!c.var.user.isAdmin) {
    return c.json(errorJson("admin_required", "Only admins can do this."), 403);
  }
  await next();
});
