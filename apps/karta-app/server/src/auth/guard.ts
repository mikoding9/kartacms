import { and, eq } from "drizzle-orm";
import type { Context } from "hono";
import { createMiddleware } from "hono/factory";
import type { AuditNote } from "../audit/trail.js";
import { APP_NAME } from "../brand.js";
import type { Db } from "../db/client.js";
import * as schema from "../db/schema.js";
import { errorJson, noSuchRoute, notThereMessage } from "../errors.js";
import type { ApiKeyService, ResolvedApiKey } from "../keys/service.js";
import { bearerKey, keyNotAllowed, type RequestKey } from "../keys/use.js";
import { manageRequired } from "../permissions/manage.js";
import type { Auth } from "./auth.js";
import { isBeforeTheGuard, requirementFor } from "./requirements.js";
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
  /** The API key they act through (D-172); undefined for a session. */
  key?: RequestKey | undefined;
  /**
   * The password they were given is temporary (D-259): until they choose their
   * own, `guardApi` and `keyGate` refuse all but what that takes.
   */
  mustChangePassword?: boolean | undefined;
}

/** Turns request headers into the signed-in user, or null. */
export type ResolveUser = (headers: Headers) => Promise<CurrentUser | null>;

/**
 * `audit`: what a handler says about its change for the audit log, or false to
 * leave it out (D-145; see audit/trail.ts).
 */
export type AuthEnv = {
  Variables: {
    user: CurrentUser;
    audit?: AuditNote | false;
    /** The personal API key of the request (D-172), also in `user.key`. */
    key?: RequestKey | undefined;
    /** A map key, which only the tile-token exchange takes. */
    mapKey?: ResolvedApiKey | undefined;
  };
};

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
        // With the row that is read anyway: no query of its own (D-259).
        mustChangePassword: schema.users.mustChangePassword,
      })
      .from(schema.users)
      .where(and(eq(schema.users.id, session.user.id), eq(schema.users.status, "active")));
    return row ? { ...row, isAdmin: can(row, "administer") } : null;
  };
}

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

/**
 * The answer to someone whose password is still the temporary one (D-259). They
 * change it at `POST /api/auth/change-password`, which comes before the guard.
 */
export const passwordChangeRequired = () =>
  errorJson("password_change_required", "Choose your own password before you go on.");

/**
 * All that a session may ask behind the guard while its password is temporary
 * (D-259): who they are, which the panel needs to show the page.
 */
const beforeOwnPassword = (method: string, path: string) =>
  (method === "GET" || method === "HEAD") && path === "/api/me";

/** What someone may do with one layer, as the guard asks it (D-171). */
export type LayerRight = "manages" | "reads" | "none";

/** The person a usable personal key acts for, with the key; undefined for any other key. */
function personOf(key: ResolvedApiKey | undefined): CurrentUser | undefined {
  if (key?.kind !== "personal" || !key.user?.active) return undefined;
  const { active: _, ...user } = key.user;
  const { id, name, prefix, access, expiresAt } = key;
  return { ...user, key: { id, name, prefix, access, expiresAt } };
}

/**
 * Who a request is from, as they are now: by its API key alone when it carries
 * one, else by the session. For what outlives the first check, such as a stream.
 */
export function personResolver(
  resolveUser: ResolveUser,
  keys: Pick<ApiKeyService, "resolve">,
): ResolveUser {
  return async (headers) => {
    const presented = bearerKey(headers);
    if (presented === undefined) return resolveUser(headers);
    return personOf(await keys.resolve(presented)) ?? null;
  };
}

/** `?api_key=` is for /ogc: on /api it is refused, valid or not, since addresses end up in logs (D-172). */
export const refuseKeyInUrl = createMiddleware<AuthEnv>(async (c, next) => {
  if (c.req.query("api_key") !== undefined) {
    return c.json(
      errorJson(
        "api_key_in_url",
        "Send the API key as `Authorization: Bearer karta_…`, never in the address: addresses end up in logs.",
      ),
      400,
    );
  }
  await next();
});

/**
 * Requests with `Authorization: Bearer karta_…` (D-172). The key alone says who
 * asks: from here on no cookie is read. It is looked up for each request, so
 * revoking it, or a change to its user, counts at once. The table of
 * requirements.ts says which routes take it, admins' keys included; a route
 * that isn't there takes none, those without a session too (sign-in,
 * invitations). `onFailed` counts a bad key, and may answer instead of the 401.
 */
export const keyGate = (
  keys: Pick<ApiKeyService, "resolve">,
  onFailed: (c: Context<AuthEnv>) => Response | undefined = () => undefined,
) =>
  createMiddleware<AuthEnv>(async (c, next) => {
    const presented = bearerKey(c.req.raw.headers);
    if (presented === undefined) return next();
    const found = await keys.resolve(presented);
    const user = personOf(found);
    const mapKey = found?.kind === "map" && found.mapId ? found : undefined;
    if (!user && !mapKey) {
      const limited = onFailed(c);
      if (limited) return limited;
      c.header("WWW-Authenticate", `Bearer error="invalid_token"`);
      // One message for unknown, revoked, expired and disabled.
      return c.json(errorJson("invalid_api_key", "The API key is not valid."), 401);
    }
    // A key of theirs does no more than their session (D-259); here, so the MCP
    // server is covered too.
    if (user?.mustChangePassword) return c.json(passwordChangeRequired(), 403);
    const match = requirementFor(c.req.method, c.req.path);
    // As with a session: a path that doesn't exist isn't one that keys may not use (D-220).
    if (user && !match && !isBeforeTheGuard(c.req.path)) return c.json(noSuchRoute("/api"), 404);
    const rule = match?.key;
    const exchange = c.req.method === "POST" && c.req.path === "/api/tile-tokens";
    if (!rule || (mapKey && !exchange)) {
      const { code, message } = keyNotAllowed(
        mapKey
          ? "A map key only reads its map: on /api it can only be exchanged for a tile token."
          : undefined,
      );
      return c.json(errorJson(code, message), 403);
    }
    if (rule === "write" && user?.key?.access === "read") {
      return c.json(
        errorJson("key_read_only", "This API key only reads. Make one that also writes."),
        403,
      );
    }
    if (user) {
      c.set("user", user);
      c.set("key", user.key);
    } else c.set("mapKey", mapKey);
    await next();
  });

/** Requires a signed-in, active user, or a key's (`keyGate`); answers 401 otherwise. */
export const requireUser = (resolveUser: ResolveUser) =>
  createMiddleware<AuthEnv>(async (c, next) => {
    if (c.var.key) return next();
    const user = await resolveUser(c.req.raw.headers);
    if (!user)
      return c.json(errorJson("unauthenticated", "You are not signed in. Sign in again."), 401);
    c.set("user", user);
    await next();
  });

/**
 * Who may call what (D-171): the one place that applies auth/requirements.ts.
 * A route the table doesn't name answers 404 to all but admins, as a path that
 * doesn't exist does (D-220). For `manage` on a layer the
 * person can't read, the answer is 404, as if it did not exist (D-085).
 * `layerRight` says what a non-admin may do with a layer; without it they
 * manage and read none (fail closed). Cross-site requests that change anything
 * are refused: the session cookie is SameSite=Lax, and an Origin other than
 * the app's is rejected here as well. Someone whose password is still the
 * temporary one gets `password_change_required` for all but `GET /api/me`,
 * admins too (D-259).
 */
export const guardApi = (
  publicAppUrl: string,
  layerRight: (user: CurrentUser, layerId: string) => Promise<LayerRight> = async () => "none",
) =>
  createMiddleware<AuthEnv>(async (c, next) => {
    // No browser sends a key by itself, so an Origin means nothing beside one (D-172).
    if (!SAFE_METHODS.has(c.req.method) && !c.var.key) {
      const origin = c.req.header("origin");
      if (origin !== undefined && origin !== publicAppUrl) {
        return c.json(
          errorJson(
            "cross_origin_request_refused",
            `This page was opened at another address than the server expects, so it can't change anything. Open ${APP_NAME} at ${publicAppUrl}. If that address is wrong, ask whoever runs this server to correct KARTA_PUBLIC_APP_URL.`,
          ),
          403,
        );
      }
    }
    const user = c.var.user;
    // Before the role is looked at: the first admin is who this is for (D-259).
    if (user.mustChangePassword && !beforeOwnPassword(c.req.method, c.req.path)) {
      return c.json(passwordChangeRequired(), 403);
    }
    if (user.isAdmin) return next();
    const match = requirementFor(c.req.method, c.req.path);
    // What the table doesn't name is closed, and looks to everyone like no route.
    if (!match) return c.json(noSuchRoute("/api"), 404);
    const { requirement } = match;
    switch (requirement.need) {
      case "user":
        return next();
      case "ability":
        if (can(user, requirement.ability)) return next();
        return c.json(
          errorJson("ability_required", "Your role doesn't allow this. Ask an admin."),
          403,
        );
      case "manage": {
        const id = match.params[requirement.param] ?? "";
        const right = await layerRight(user, id);
        if (right === "manages") return next();
        if (right === "reads") {
          const { code, message } = manageRequired();
          return c.json(errorJson(code, message), 403);
        }
        return c.json(errorJson("layer_not_found", notThereMessage("layer"), { id }), 404);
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
