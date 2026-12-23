/**
 * What every `/api` route behind the session needs (D-171), in one table:
 * signed in, an ability, `manage` on the layer in the path, or admin.
 * `guardApi` applies it. A route that is not here is for admins only.
 *
 * This is the first check, not the only one: what depends on the body, on a
 * map's owner or on an upload's team is the service's, and services that
 * change a layer check `manage` again in their transaction (`assertManages`).
 *
 * The routes that need no session (health, sign-in, invitations, password
 * resets, the tile-token exchange with an API key) are mounted before the guard.
 */
import type { Ability } from "./roles.js";

export type Requirement =
  | { need: "user" }
  | { need: "ability"; ability: Ability }
  /** `param`: the path parameter that holds the layer's id. */
  | { need: "manage"; param: string }
  | { need: "admin" };

export type Method = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

const user: Requirement = { need: "user" };
const publisher: Requirement = { need: "ability", ability: "manage_layers" };
const manage: Requirement = { need: "manage", param: "id" };
const admin: Requirement = { need: "admin" };

/** In order: the first row that matches decides. Paths are under /api, as Hono writes them. */
export const REQUIREMENTS: readonly (readonly [Method, string, Requirement])[] = [
  // One's own account and dashboard.
  ["GET", "/me", user],
  ["PATCH", "/me", user],
  ["GET", "/stats", user],
  // The stream sends each person the jobs they may see (D-145, D-169).
  ["GET", "/events", user],
  // Changes nothing in the catalog (D-044); "View as" is refused to non-admins there.
  ["POST", "/tile-tokens", user],

  // API keys: one's own; the service checks whose it is. Map keys are for admins.
  ["GET", "/api-keys", user],
  ["POST", "/api-keys", user],
  ["POST", "/api-keys/:id/revoke", user],
  ["POST", "/maps/:id/keys", admin],

  // Layers. Reads answer 404 for a layer the person can't read (D-085).
  ["GET", "/sources/postgis", admin],
  ["GET", "/layers", user],
  ["POST", "/layers", admin],
  ["POST", "/layers/remote", admin],
  ["POST", "/remote/probe", admin],
  ["GET", "/layers/:id", user],
  // Visibility also needs "Can make public" (D-170), checked by the service.
  ["PATCH", "/layers/:id", manage],
  ["DELETE", "/layers/:id", manage],
  // Where a remote layer's tiles come from, and its secret (rule 13).
  ["PATCH", "/layers/:id/remote", admin],
  ["GET", "/layers/:id/feature-settings", manage],
  ["GET", "/layers/:id/attributes/:name/stats", manage],
  ["POST", "/layers/:id/refresh", manage],
  ["POST", "/layers/:id/reprocess", manage],
  ["POST", "/layers/:id/publish", manage],
  ["GET", "/layers/:id/builds", manage],
  ["GET", "/layers/:id/cache", manage],
  ["DELETE", "/layers/:id/cache", manage],
  ["GET", "/layers/:id/files", manage],
  ["GET", "/layers/:id/upload/download", manage],
  // Maps the person can't read are counted, not named.
  ["GET", "/layers/:id/maps", manage],
  ["PUT", "/layers/:id/thumbnail", manage],
  // Who reads a layer is decided by admins (D-169).
  ["GET", "/layers/:id/permissions", admin],
  ["PUT", "/layers/:id/permissions/:teamId", admin],
  ["DELETE", "/layers/:id/permissions/:teamId", admin],

  ["GET", "/layers/:id/styles", user],
  ["POST", "/layers/:id/styles", manage],
  ["GET", "/layers/:id/styles/:styleId", user],
  ["PATCH", "/layers/:id/styles/:styleId", manage],
  ["DELETE", "/layers/:id/styles/:styleId", manage],
  ["POST", "/layers/:id/styles/:styleId/default", manage],

  // Features: the services apply the read and write permissions, row rules included (D-125).
  ["GET", "/layers/:id/items", user],
  ["GET", "/layers/:id/items/count", user],
  ["GET", "/layers/:id/items/:fid", user],
  ["POST", "/layers/:id/items", user],
  ["PATCH", "/layers/:id/items/:fid", user],
  ["DELETE", "/layers/:id/items/:fid", user],
  ["GET", "/layers/:id/edits", manage],

  // Exports (D-099, D-100): the service checks the layer, and whose an export is.
  ["POST", "/layers/:id/exports", user],
  ["POST", "/layers/:id/exports/estimate", user],
  ["GET", "/layers/:id/cog/download", user],
  ["GET", "/exports", user],
  ["GET", "/exports/:id", user],
  ["GET", "/exports/:id/download", user],
  ["POST", "/exports/:id/cancel", user],
  ["DELETE", "/exports/:id", user],

  // Maps: the service applies the owner's rules (D-085, D-133, D-170).
  ["GET", "/maps", user],
  ["POST", "/maps", user],
  ["GET", "/maps/:id", user],
  ["PUT", "/maps/:id", user],
  ["PATCH", "/maps/:id", user],
  ["DELETE", "/maps/:id", user],
  ["POST", "/maps/:id/duplicate", user],
  ["GET", "/maps/:id/teams", user],
  ["PUT", "/maps/:id/teams/:teamId", user],
  ["DELETE", "/maps/:id/teams/:teamId", user],
  ["GET", "/maps/:id/thumbnail", user],
  ["PUT", "/maps/:id/thumbnail", user],
  // Making it public takes more; an owner may always make theirs private (D-170).
  ["POST", "/maps/:id/visibility", user],

  // Uploads and jobs: the services show and change only their teams' uploads,
  // their own jobs and those of layers they manage (D-169).
  ["GET", "/uploads/settings", publisher],
  ["GET", "/uploads", publisher],
  ["POST", "/uploads", publisher],
  ["GET", "/uploads/:id", publisher],
  ["DELETE", "/uploads/:id", publisher],
  ["POST", "/uploads/:id/parts", publisher],
  ["POST", "/uploads/:id/complete", publisher],
  ["POST", "/uploads/:id/abort", publisher],
  ["GET", "/jobs", publisher],
  ["GET", "/jobs/:id", publisher],
  ["POST", "/jobs/:id/cancel", publisher],
  ["POST", "/jobs/:id/retry", publisher],

  // What maps and styles are made with: anyone picks, admins change.
  ["GET", "/basemaps", user],
  ["POST", "/basemaps", admin],
  ["POST", "/basemaps/check", admin],
  ["PATCH", "/basemaps/:id", admin],
  ["DELETE", "/basemaps/:id", admin],
  ["POST", "/basemaps/:id/default", admin],
  ["GET", "/sprite-sets", user],
  ["POST", "/sprite-sets", admin],
  ["PATCH", "/sprite-sets/:id", admin],
  ["DELETE", "/sprite-sets/:id", admin],
  ["POST", "/sprite-sets/:id/icons", admin],
  ["PATCH", "/sprite-sets/:id/icons/:iconId", admin],
  ["DELETE", "/sprite-sets/:id/icons/:iconId", admin],
  ["GET", "/sprite-sets/:id/icons/:iconId/svg", user],
  ["GET", "/fonts", user],
  ["POST", "/fonts", admin],
  ["DELETE", "/fonts/:id", admin],

  // People, teams, settings and the audit log.
  ["GET", "/users", admin],
  ["POST", "/users", admin],
  ["PATCH", "/users/:id", admin],
  ["DELETE", "/users/:id", admin],
  ["POST", "/users/:id/link", admin],
  ["GET", "/teams", admin],
  ["POST", "/teams", admin],
  ["GET", "/teams/:id", admin],
  ["PATCH", "/teams/:id", admin],
  ["DELETE", "/teams/:id", admin],
  ["PUT", "/teams/:id/members/:userId", admin],
  ["DELETE", "/teams/:id/members/:userId", admin],
  ["GET", "/teams/:id/permissions", admin],
  ["GET", "/settings/catalogue", admin],
  ["PATCH", "/settings/catalogue", admin],
  ["GET", "/audit", admin],
];

const compiled = REQUIREMENTS.map(([method, path, requirement]) => ({
  method,
  requirement,
  names: [...path.matchAll(/:([A-Za-z0-9_]+)/g)].map((m) => m[1] as string),
  pattern: new RegExp(`^/api${path.replace(/:[A-Za-z0-9_]+/g, "([^/]+)")}$`),
}));

/** A path parameter as Hono gives it to the handler. */
function decoded(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/**
 * What the request needs, with the path's parameters. Undefined when no row
 * matches: the caller then asks for an admin. HEAD is judged as GET.
 */
export function requirementFor(
  method: string,
  path: string,
): { requirement: Requirement; params: Record<string, string> } | undefined {
  const asked = method === "HEAD" ? "GET" : method;
  for (const row of compiled) {
    if (row.method !== asked) continue;
    const match = row.pattern.exec(path);
    if (!match) continue;
    const params = Object.fromEntries(
      row.names.map((name, i) => [name, decoded(match[i + 1] ?? "")]),
    );
    return { requirement: row.requirement, params };
  }
  return undefined;
}
