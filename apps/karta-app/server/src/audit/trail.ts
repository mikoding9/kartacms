import type { Context } from "hono";
import { createMiddleware } from "hono/factory";
import { matchedRoutes } from "hono/route";
import type { AuthEnv } from "../auth/guard.js";
import type { McpBindings } from "../mcp/call.js";
import { reason } from "../reason.js";
import type { AuditService } from "./service.js";

/**
 * What a handler may say about its change (D-145), with `c.set("audit", …)`:
 * a title or details the middleware cannot work out, or `false` when the
 * request changed nothing worth recording.
 */
export interface AuditNote {
  title?: string | undefined;
  entityType?: string | undefined;
  /** Null: the thing has no id yet, and the answer's is something else's. */
  entityId?: string | null | undefined;
  action?: string | undefined;
  details?: Record<string, unknown> | undefined;
}

/** Path segments that name a collection, and the entity type of one item in it. */
const COLLECTIONS: Record<string, string> = {
  layers: "layer",
  maps: "map",
  versions: "map_version",
  styles: "style",
  users: "user",
  teams: "team",
  "api-keys": "api_key",
  keys: "api_key",
  basemaps: "basemap",
  fonts: "font",
  "sprite-sets": "sprite_set",
  icons: "icon",
  uploads: "upload",
  exports: "export",
  jobs: "job",
  items: "feature",
  permissions: "permission",
  webhooks: "webhook",
  deliveries: "webhook_delivery",
  fields: "field",
  attachments: "attachment",
  "attachment-imports": "attachment_import",
};

/** A collection whose meaning depends on its parent: a map's teams are who may open it. */
const NESTED: Record<string, string> = { "maps/teams": "map_access" };

/** The last segment of an action route, as the action it records. */
const VERBS: Record<string, string> = {
  thumbnail: "set_thumbnail",
  cache: "purge_cache",
  visibility: "set_visibility",
  listing: "set_listing",
  default: "set_default",
  remote: "update",
};

/**
 * POSTs that change nothing: token exchanges, signing upload parts, estimates
 * and probes. Keyed by method and route pattern.
 */
const NOT_CHANGES = new Set([
  "POST /api/tile-tokens",
  "POST /api/uploads/:id/parts",
  "POST /api/layers/:id/exports/estimate",
  "POST /api/basemaps/check",
  "POST /api/remote/probe",
  "POST /api/recipes/check",
  // Visitors see nothing of a draft until it is saved, and that is recorded (D-207).
  "PUT /api/maps/:id/draft",
  "POST /api/map-drafts/:id/camera",
  // Changes nothing until the map's design names the picture, and that is recorded.
  "POST /api/maps/:id/images",
  // Changes nothing until the setting names the picture, and that is recorded.
  "POST /api/settings/catalogue/images/logo",
  "POST /api/settings/catalogue/images/hero",
]);

export interface DescribedChange {
  action: string;
  entityType: string;
  /** The route parameter holding the entity's id, if the route names one. */
  idParam: string | null;
  parent: { entityType: string; idParam: string } | null;
}

const METHOD_ACTIONS: Record<string, string> = {
  POST: "create",
  PUT: "update",
  PATCH: "update",
  DELETE: "delete",
};

/**
 * What a change through /api is, from its method and route pattern alone, e.g.
 * `DELETE /api/layers/:id/styles/:styleId` → delete style `styleId` of layer `id`.
 * Null for requests that change nothing.
 */
export function describeChange(method: string, route: string): DescribedChange | null {
  const methodAction = METHOD_ACTIONS[method];
  if (!methodAction || NOT_CHANGES.has(`${method} ${route}`)) return null;
  const segments = route
    .replace(/^\/api\/?/, "")
    .split("/")
    .filter(Boolean);
  if (segments[0] === "me") {
    return { action: "update", entityType: "user", idParam: null, parent: null };
  }
  if (segments[0] === "settings") {
    return { action: "update", entityType: "settings", idParam: null, parent: null };
  }
  const resources: { name: string; param: string | null }[] = [];
  for (const segment of segments) {
    const last = resources.at(-1);
    if (segment.startsWith(":") && last) last.param = segment.slice(1);
    else resources.push({ name: segment, param: null });
  }
  let action = methodAction;
  const tail = resources.at(-1);
  if (!tail) return null;
  if (!(tail.name in COLLECTIONS) && resources.length > 1) {
    // An action route (`/layers/:id/refresh`) or a kind of create (`/layers/remote`).
    resources.pop();
    const target = resources.at(-1);
    if (target?.param) action = VERBS[tail.name] ?? tail.name.replaceAll("-", "_");
  }
  const target = resources.at(-1);
  if (!target) return null;
  const parent = resources.at(-2);
  const entityType =
    (parent && NESTED[`${parent.name}/${target.name}`]) ??
    COLLECTIONS[target.name] ??
    target.name.replaceAll("-", "_");
  return {
    action,
    entityType,
    idParam: target.param,
    parent:
      parent?.param != null
        ? {
            entityType: COLLECTIONS[parent.name] ?? parent.name.replaceAll("-", "_"),
            idParam: parent.param,
          }
        : null,
  };
}

/**
 * The route pattern of the handler that answers, under /api: the first matched
 * route that is not middleware (`use` routes match every method, as ALL).
 */
function routeOf(c: Context): string | null {
  const handler = matchedRoutes(c).find((route) => route.method !== "ALL");
  if (!handler) return null;
  const path = handler.path;
  return path.startsWith("/api") ? path : `/api${path === "/" ? "" : path}`;
}

/** The parameters of `pattern` in `path`, e.g. `/api/layers/:id` in `/api/layers/42`. */
export function paramsOf(pattern: string, path: string): Record<string, string> {
  const names = pattern.split("/");
  const values = (path.startsWith("/api") ? path : `/api${path}`).split("/");
  const params: Record<string, string> = {};
  names.forEach((name, i) => {
    const value = values[i];
    if (name.startsWith(":") && value !== undefined) {
      params[
        name
          .slice(1)
          .replace(/\{.*\}$/, "")
          .replace(/\?$/, "")
      ] = decodeURIComponent(value);
    }
  });
  return params;
}

/** Bigger answers are not read for an id or a title. */
const MAX_BODY = 256 * 1024;

/** The id and title of the object an answer carries, e.g. `{ layer: { id, title } }`. */
export function idAndTitle(body: unknown): { id: string | null; title: string | null } {
  if (!body || typeof body !== "object" || Array.isArray(body)) return { id: null, title: null };
  const record = body as Record<string, unknown>;
  const pick = (object: Record<string, unknown>) => {
    const title = [object.title, object.name, object.filename, object.email].find(
      (value): value is string => typeof value === "string" && value.length > 0,
    );
    return {
      id: typeof object.id === "string" ? object.id : null,
      title: title ?? null,
    };
  };
  if (typeof record.id === "string") return pick(record);
  for (const value of Object.values(record)) {
    if (value && typeof value === "object" && !Array.isArray(value)) {
      const inner = value as Record<string, unknown>;
      if (typeof inner.id === "string") return pick(inner);
    }
  }
  return { id: null, title: null };
}

async function readBody(response: Response): Promise<unknown> {
  if (!(response.headers.get("content-type") ?? "").includes("application/json")) return null;
  const length = Number(response.headers.get("content-length") ?? 0);
  if (length > MAX_BODY) return null;
  try {
    const text = await response.clone().text();
    return text.length > MAX_BODY ? null : JSON.parse(text);
  } catch {
    return null;
  }
}

/**
 * Records every successful change through /api (D-145), just after the
 * handler: who, what kind of thing, which one, and what happened. Best effort:
 * a failure to record is logged and never fails the request. Mounted after the
 * session guard, so open routes (sign-in, invitations) are not recorded here but where they are
 * handled.
 */
export function auditTrail(audit: AuditService, log: (message: string) => void) {
  return createMiddleware<AuthEnv>(async (c, next) => {
    const method = c.req.method;
    const route = method in METHOD_ACTIONS ? routeOf(c) : null;
    const described = route ? describeChange(method, route) : null;
    if (!route || !described) return next();
    const params = paramsOf(route, c.req.path);
    // A deleted entity's title is read first, while its row still exists.
    let titleBefore: string | null = null;
    if (method === "DELETE" && described.idParam && params[described.idParam]) {
      titleBefore = await audit
        .titleOf(described.entityType, params[described.idParam] as string)
        .catch(() => null);
    }
    await next();
    const status = c.res.status;
    if (status < 200 || status >= 300) return;
    const note = c.get("audit");
    if (note === false) return;
    try {
      const user = c.get("user");
      const noId = note?.entityId === null;
      let entityId =
        note?.entityId ?? (described.idParam ? (params[described.idParam] ?? null) : null);
      if (described.entityType === "user" && route === "/api/me") entityId = user.id;
      let title = note?.title ?? null;
      if (!title || (!entityId && !noId)) {
        const found = idAndTitle(await readBody(c.res));
        if (!noId) entityId ??= found.id;
        title ??= found.title;
      }
      title ??= titleBefore;
      const entityType = note?.entityType ?? described.entityType;
      if (!title && entityId && method !== "DELETE")
        title = await audit.titleOf(entityType, entityId);
      const parent = described.parent
        ? { type: described.parent.entityType, id: params[described.parent.idParam] ?? null }
        : null;
      const via = (c.env as McpBindings | undefined)?.karta_via;
      const details = {
        ...(parent ? { parent } : {}),
        ...(via ? { via } : {}),
        ...(note?.details ?? {}),
      };
      await audit.record({
        actorId: user.id,
        actorLabel: user.email,
        action: note?.action ?? described.action,
        entityType,
        entityId,
        title,
        method,
        route,
        status,
        details: Object.keys(details).length ? details : null,
        key: c.get("key"),
      });
    } catch (error) {
      log(`audit: could not record ${method} ${c.req.path}: ${reason(error)}`);
    }
  });
}
