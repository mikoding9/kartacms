/**
 * What every `/api` route behind the session needs (D-171), in one table:
 * signed in, an ability, `manage` on the layer in the path, or admin.
 * `guardApi` applies it. A route that is not here is closed to all but admins,
 * and answers them 404 (D-220).
 *
 * This is the first check, not the only one: what depends on the body, on a
 * map's owner or on an upload's team is the service's, and services that
 * change a layer check `manage` again in their transaction (`assertManages`).
 *
 * The routes that need no session (health, sign-in, invitations, password
 * resets, the tile-token exchange with an API key) are mounted before the guard.
 */
import type { KeyAccess } from "../keys/use.js";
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

/**
 * In order: the first row that matches decides. Paths are under /api, as Hono
 * writes them. The last column says which API key may use the route, admins'
 * keys included (D-172): `read` any personal key, `write` one that writes.
 * Without it the route is closed to keys: people, teams, permissions, shares,
 * visibility, keys, the account, settings, the audit log, and what a leaked key
 * could use to reach further (remote sources and their secrets, basemaps, icons,
 * fonts, a layer's or basemap's thumbnail). A map's thumbnail is open to a key
 * that writes (D-235), though the public may see it: scripts that make maps set it.
 */
export const REQUIREMENTS: readonly (readonly [Method, string, Requirement, KeyAccess?])[] = [
  // One's own account and dashboard.
  ["GET", "/me", user, "read"],
  ["PATCH", "/me", user],
  // Numbers of the key's own person, and what a script needs before it sends a file (D-264).
  ["GET", "/me/storage", user, "read"],
  ["GET", "/stats", user, "read"],
  // The sample data (D-219), one's own: for the panel, so closed to keys.
  ["GET", "/sample", publisher],
  ["POST", "/sample", publisher],
  ["DELETE", "/sample", publisher],
  ["GET", "/sample/removal", publisher],
  // Whether the background work stands still (D-185).
  ["GET", "/background", admin, "read"],
  ["GET", "/storage", admin, "read"],
  // The stream sends each person the jobs they may see (D-145, D-169).
  ["GET", "/events", user, "read"],
  // Changes nothing in the catalog (D-044); "View as" is refused to non-admins there.
  ["POST", "/tile-tokens", user, "read"],

  // The tools of the MCP server call the other routes, each with its own row here (D-245).
  ["POST", "/mcp", user, "read"],

  // API keys: one's own; the service checks whose it is. Map keys are for admins.
  ["GET", "/api-keys", user],
  ["POST", "/api-keys", user],
  ["POST", "/api-keys/:id/revoke", user],
  ["POST", "/maps/:id/keys", admin],

  // Layers. Reads answer 404 for a layer the person can't read (D-085).
  ["GET", "/sources/postgis", admin, "read"],
  ["GET", "/layers", user, "read"],
  ["POST", "/layers", admin, "write"],
  ["POST", "/layers/remote", admin],
  // Starts empty (D-179): whoever may upload.
  ["POST", "/layers/empty", publisher, "write"],
  ["POST", "/remote/probe", admin],
  ["GET", "/layers/:id", user, "read"],
  // Visibility also needs "Can make public" (D-170), checked by the service.
  ["PATCH", "/layers/:id", manage, "write"],
  ["DELETE", "/layers/:id", manage, "write"],
  ["PUT", "/layers/:id/listing", admin],
  // Where a remote layer's tiles come from, and its secret (rule 13).
  ["PATCH", "/layers/:id/remote", admin],
  // Fields (D-178). A key adds, but never renames or removes.
  ["POST", "/layers/:id/fields", manage, "write"],
  ["PATCH", "/layers/:id/fields/:name", manage],
  ["DELETE", "/layers/:id/fields/:name", manage],
  ["GET", "/layers/:id/fields/:name/usage", manage, "read"],
  ["GET", "/layers/:id/feature-settings", manage, "read"],
  ["GET", "/layers/:id/attributes/:name/stats", manage, "read"],
  ["POST", "/layers/:id/refresh", manage, "write"],
  ["POST", "/layers/:id/reprocess", manage, "write"],
  // Layers made from other layers (D-253). What the person may read of the sources is the
  // service's to say.
  ["POST", "/recipes/check", publisher, "read"],
  ["POST", "/recipes", publisher, "write"],
  // The custom tools a recipe can use (D-260). The same for everyone who may make layers.
  ["GET", "/tools", publisher, "read"],
  ["GET", "/layers/:id/recipe", manage, "read"],
  ["PUT", "/layers/:id/recipe", manage, "write"],
  ["DELETE", "/layers/:id/recipe", manage, "write"],
  ["POST", "/layers/:id/recipe/run", manage, "write"],
  ["GET", "/layers/:id/made-layers", user, "read"],
  // A key starts a reload and never says from where (D-176).
  ["GET", "/layers/:id/schedule", manage, "read"],
  ["PUT", "/layers/:id/schedule", manage],
  ["DELETE", "/layers/:id/schedule", manage],
  ["POST", "/layers/:id/schedule/run", manage, "write"],
  // Of the layers the person manages.
  ["GET", "/schedules/failures", publisher, "read"],
  ["POST", "/layers/:id/publish", manage, "write"],
  ["GET", "/layers/:id/builds", manage, "read"],
  ["GET", "/layers/:id/cache", manage, "read"],
  ["DELETE", "/layers/:id/cache", manage, "write"],
  ["GET", "/layers/:id/files", manage, "read"],
  ["GET", "/layers/:id/upload/download", manage, "read"],
  // Maps the person can't read are counted, not named.
  ["GET", "/layers/:id/maps", manage, "read"],
  ["PUT", "/layers/:id/thumbnail", manage],
  // Who reads a layer is decided by admins (D-169).
  // Whether a registered table can be edited is an admin's to say, never a key's (D-192).
  ["GET", "/layers/:id/editing", admin],
  ["PUT", "/layers/:id/editing", admin],
  ["GET", "/layers/:id/permissions", admin],
  ["PUT", "/layers/:id/permissions/:teamId", admin],
  ["DELETE", "/layers/:id/permissions/:teamId", admin],

  ["GET", "/layers/:id/styles", user, "read"],
  ["POST", "/layers/:id/styles", manage, "write"],
  ["GET", "/layers/:id/styles/:styleId", user, "read"],
  ["PATCH", "/layers/:id/styles/:styleId", manage, "write"],
  ["DELETE", "/layers/:id/styles/:styleId", manage, "write"],
  ["POST", "/layers/:id/styles/:styleId/default", manage, "write"],

  // Features: the services apply the read and write permissions, row rules included (D-125).
  ["GET", "/layers/:id/items", user, "read"],
  ["GET", "/layers/:id/items/count", user, "read"],
  ["GET", "/layers/:id/items/:fid", user, "read"],
  ["POST", "/layers/:id/items", user, "write"],
  ["PATCH", "/layers/:id/items/:fid", user, "write"],
  ["DELETE", "/layers/:id/items/:fid", user, "write"],
  ["GET", "/layers/:id/edits", manage, "read"],
  // One feature's history, and restoring from it, for whoever may edit it (D-181).
  ["GET", "/layers/:id/items/:fid/edits", user, "read"],
  ["GET", "/layers/:id/edits/:editId/restore", user, "read"],
  ["POST", "/layers/:id/edits/:editId/restore", user, "write"],

  // Photos and PDFs (D-186): for who reads the feature, and changed by who may edit it.
  ["GET", "/attachments/settings", user, "read"],
  ["GET", "/layers/:id/items/:fid/attachments", user, "read"],
  ["POST", "/layers/:id/items/:fid/attachments", user, "write"],
  ["PUT", "/layers/:id/items/:fid/attachments/order", user, "write"],
  ["GET", "/layers/:id/attachments/summary", manage, "read"],
  ["POST", "/layers/:id/attachments/:aid/complete", user, "write"],
  ["PATCH", "/layers/:id/attachments/:aid", user, "write"],
  ["DELETE", "/layers/:id/attachments/:aid", user, "write"],
  ["POST", "/layers/:id/attachments/:aid/restore", user, "write"],
  ["GET", "/layers/:id/attachments/:aid/original", user, "read"],

  // Many of them from a zip (D-190): an import can touch every feature. The service
  // also refuses a manager who may edit only some rows.
  ["GET", "/layers/:id/attachment-imports", manage, "read"],
  ["POST", "/layers/:id/attachment-imports", manage, "write"],
  ["GET", "/layers/:id/attachment-imports/:iid", manage, "read"],
  ["POST", "/layers/:id/attachment-imports/:iid/complete", manage, "write"],
  ["GET", "/layers/:id/attachment-imports/:iid/preview", manage, "read"],
  ["GET", "/layers/:id/attachment-imports/:iid/files", manage, "read"],
  ["POST", "/layers/:id/attachment-imports/:iid/start", manage, "write"],
  ["POST", "/layers/:id/attachment-imports/:iid/stop", manage, "write"],
  ["POST", "/layers/:id/attachment-imports/:iid/undo", manage, "write"],

  // Exports (D-099, D-100): the service checks the layer, and whose an export is.
  ["POST", "/layers/:id/exports", user, "write"],
  ["POST", "/layers/:id/exports/estimate", user, "read"],
  ["GET", "/layers/:id/cog/download", user, "read"],
  ["GET", "/exports", user, "read"],
  ["GET", "/exports/:id", user, "read"],
  ["GET", "/exports/:id/download", user, "read"],
  ["POST", "/exports/:id/cancel", user, "write"],
  ["DELETE", "/exports/:id", user, "write"],

  // Maps: the service applies the owner's rules (D-085, D-133, D-170).
  ["GET", "/maps", user, "read"],
  ["POST", "/maps", user, "write"],
  ["GET", "/maps/:id", user, "read"],
  ["PUT", "/maps/:id", user, "write"],
  ["PATCH", "/maps/:id", user, "write"],
  ["DELETE", "/maps/:id", user, "write"],
  ["POST", "/maps/:id/duplicate", user, "write"],
  // Drafts and their preview (D-207): for whoever may edit the map, which the service
  // checks. Not for API keys: a draft belongs to someone sitting at the editor.
  ["GET", "/maps/:id/draft", user],
  ["PUT", "/maps/:id/draft", user],
  ["GET", "/maps/:id/images/:name", user, "read"],
  // Pictures for a map's page: a key that writes the page sends them too (D-252).
  ["POST", "/maps/:id/images", user, "write"],
  ["GET", "/map-drafts/:id/style.json", user],
  ["GET", "/map-drafts/:id/data/:block", user],
  ["GET", "/map-drafts/:id/events", user],
  ["POST", "/maps/:id/block-data", user],
  ["POST", "/map-drafts/:id/camera", user],
  // Earlier versions (D-217): as drafts.
  ["GET", "/maps/:id/versions", user],
  ["PATCH", "/maps/:id/versions/:versionId", user],
  ["DELETE", "/maps/:id/versions/:versionId", user],
  ["POST", "/maps/:id/versions/:versionId/restore", user],
  ["GET", "/maps/:id/teams", user],
  ["PUT", "/maps/:id/teams/:teamId", user],
  ["DELETE", "/maps/:id/teams/:teamId", user],
  ["GET", "/maps/:id/thumbnail", user, "read"],
  // A key sets a picture, and never takes one off (D-235).
  ["PUT", "/maps/:id/thumbnail", user, "write"],
  ["DELETE", "/maps/:id/thumbnail", user],
  // Making it public takes more; an owner may always make theirs private (D-170).
  ["POST", "/maps/:id/visibility", user],
  ["PUT", "/maps/:id/listing", admin],

  // Uploads and jobs: the services show and change only their teams' uploads,
  // their own jobs and those of layers they manage (D-169).
  ["GET", "/uploads/settings", publisher, "read"],
  ["GET", "/uploads", publisher, "read"],
  ["POST", "/uploads", publisher, "write"],
  ["GET", "/uploads/:id", publisher, "read"],
  ["GET", "/uploads/:id/download", publisher, "read"],
  ["DELETE", "/uploads/:id", publisher, "write"],
  ["POST", "/uploads/:id/parts", publisher, "write"],
  ["POST", "/uploads/:id/complete", publisher, "write"],
  ["POST", "/uploads/:id/abort", publisher, "write"],
  // For the field of the panel that chooses a file's system (D-281), so closed to keys.
  ["GET", "/coordinate-systems", user],
  ["GET", "/jobs", publisher, "read"],
  ["GET", "/jobs/:id", publisher, "read"],
  ["POST", "/jobs/:id/cancel", publisher, "write"],
  ["POST", "/jobs/:id/retry", publisher, "write"],

  // What maps and styles are made with: anyone picks, admins change.
  ["GET", "/basemaps", user, "read"],
  ["POST", "/basemaps", admin],
  ["POST", "/basemaps/check", admin],
  ["PATCH", "/basemaps/:id", admin],
  ["DELETE", "/basemaps/:id", admin],
  ["POST", "/basemaps/:id/default", admin],
  ["GET", "/basemaps/:id/thumbnail", user, "read"],
  ["PUT", "/basemaps/:id/thumbnail", admin],
  ["GET", "/sprite-sets", user, "read"],
  ["POST", "/sprite-sets", admin],
  ["PATCH", "/sprite-sets/:id", admin],
  ["DELETE", "/sprite-sets/:id", admin],
  ["POST", "/sprite-sets/:id/icons", admin],
  ["PATCH", "/sprite-sets/:id/icons/:iconId", admin],
  ["DELETE", "/sprite-sets/:id/icons/:iconId", admin],
  ["GET", "/sprite-sets/:id/icons/:iconId/svg", user, "read"],
  ["GET", "/fonts", user, "read"],
  ["GET", "/fonts/:id/file", user, "read"],
  ["POST", "/fonts", admin],
  ["DELETE", "/fonts/:id", admin],

  // People, teams, settings and the audit log.
  ["GET", "/users", admin],
  ["POST", "/users", admin],
  ["PATCH", "/users/:id", admin],
  ["DELETE", "/users/:id", admin],
  ["GET", "/users/:id/data", admin],
  ["POST", "/users/:id/link", admin],
  ["GET", "/teams", admin],
  ["POST", "/teams", admin],
  ["GET", "/teams/:id", admin],
  ["PATCH", "/teams/:id", admin],
  ["DELETE", "/teams/:id", admin],
  ["PUT", "/teams/:id/members/:userId", admin],
  ["DELETE", "/teams/:id/members/:userId", admin],
  ["GET", "/teams/:id/permissions", admin],
  // Where they send to, and their secrets (D-177).
  ["GET", "/webhooks", admin],
  ["POST", "/webhooks", admin],
  ["PATCH", "/webhooks/:id", admin],
  ["DELETE", "/webhooks/:id", admin],
  ["POST", "/webhooks/:id/rotate-secret", admin],
  ["POST", "/webhooks/:id/test", admin],
  ["GET", "/webhooks/:id/deliveries", admin],
  ["POST", "/webhooks/:id/deliveries/:deliveryId/resend", admin],
  ["GET", "/settings/catalogue", admin],
  ["PATCH", "/settings/catalogue", admin],
  ["GET", "/settings/catalogue/items", admin],
  ["POST", "/settings/catalogue/images/logo", admin],
  ["POST", "/settings/catalogue/images/hero", admin],
  ["GET", "/settings/catalogue/images/:name", admin],
  ["GET", "/audit", admin],
];

const compiled = REQUIREMENTS.map(([method, path, requirement, key]) => ({
  method,
  requirement,
  key,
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

/** What is served before the guard; no key opens it. */
const BEFORE_THE_GUARD =
  /^\/api\/(auth|health|invitations|metrics|openapi\.json|password-resets)(\/|$)/;

export const isBeforeTheGuard = (path: string): boolean => BEFORE_THE_GUARD.test(path);

/**
 * What the request needs, with the path's parameters. Undefined when no row
 * matches: `guardApi` then lets only admins through. HEAD is judged as GET.
 */
export function requirementFor(
  method: string,
  path: string,
):
  | { requirement: Requirement; key: KeyAccess | undefined; params: Record<string, string> }
  | undefined {
  const asked = method === "HEAD" ? "GET" : method;
  for (const row of compiled) {
    if (row.method !== asked) continue;
    const match = row.pattern.exec(path);
    if (!match) continue;
    const params = Object.fromEntries(
      row.names.map((name, i) => [name, decoded(match[i + 1] ?? "")]),
    );
    return { requirement: row.requirement, key: row.key, params };
  }
  return undefined;
}
