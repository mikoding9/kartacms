import { Hono } from "hono";
import { createMiddleware } from "hono/factory";
import { z } from "zod";
import type { AuthEnv } from "../auth/guard.js";
import { ApiError, apiErrorResponse } from "../errors.js";
import { jobToJson } from "../jobs/service.js";
import type { PermissionService } from "../permissions/service.js";
import type { LayerRegistry } from "../registry/layers.js";

const RegisterBody = z.strictObject({
  schema: z.string().min(1),
  table: z.string().min(1),
  geometryColumn: z.string().min(1).optional(),
  primaryKey: z.string().min(1).optional(),
  title: z.string().max(200).optional(),
});

const nullableText = (max: number) =>
  z
    .string()
    .max(max)
    .transform((v) => v.trim() || null)
    .nullable()
    .optional();

const UpdateBody = z.strictObject({
  title: z.string().max(200).optional(),
  description: nullableText(5000),
  attribution: nullableText(1000),
  licence: nullableText(200),
  visibility: z.enum(["public", "private"]).optional(),
  minZoom: z.number().int().optional(),
  maxZoom: z.number().int().optional(),
  mode: z.enum(["live", "cached", "published"]).optional(),
  // Range and whole seconds are the registry's check (invalid_cache_max_age).
  cacheMaxAgeSeconds: z.number().optional(),
  // D-086: a switch to cached or public removes row rules only when allowed.
  dropRowRules: z.boolean().optional(),
  wholeLayerRead: z.array(z.uuid()).max(1000).optional(),
});

// Range and whole numbers are the registry's check (invalid_max_zoom).
const PublishBody = z.strictObject({
  maxZoom: z.number().optional(),
  dropRowRules: z.boolean().optional(),
  wholeLayerRead: z.array(z.uuid()).max(1000).optional(),
});

const PermissionBody = z.strictObject({
  // Checked against the layer's attributes by validateRowRule (invalid_row_rule).
  rowFilter: z
    .unknown()
    .refine((v) => v !== undefined, "rowFilter is required; null for the whole layer."),
});

/** Stands in when no permission service is given: nothing readable, nothing to change. */
const noPermissions: PermissionService = {
  forLayer: () =>
    Promise.reject(new ApiError(503, "unavailable", "Permissions are not served here.")),
  put: () => Promise.reject(new ApiError(503, "unavailable", "Permissions are not served here.")),
  remove: () =>
    Promise.reject(new ApiError(503, "unavailable", "Permissions are not served here.")),
  role: async () => undefined,
  readAccess: async () => new Map(),
};

/** The layer, or undefined when there is none; other errors are thrown. */
async function findLayer(registry: Pick<LayerRegistry, "get">, id: string) {
  try {
    return await registry.get(id);
  } catch (e) {
    if (e instanceof ApiError && e.status === 404) return undefined;
    throw e;
  }
}

const unknownLayer = (id: string) => ({ error: "not_found", message: `No layer with id ${id}.` });

/**
 * GET and HEAD of one layer and what hangs off it (its styles) answer 404 to
 * a non-admin who cannot read the layer, as if it did not exist (D-085).
 */
export function layerReadGuard(
  registry: Pick<LayerRegistry, "get">,
  permissions: Pick<PermissionService, "readAccess"> = noPermissions,
) {
  return createMiddleware<AuthEnv>(async (c, next) => {
    const user = c.var.user;
    if (user.isAdmin || (c.req.method !== "GET" && c.req.method !== "HEAD")) return next();
    const id = c.req.param("id") ?? "";
    const layer = await findLayer(registry, id);
    const access = layer ? await permissions.readAccess(user, [layer]) : undefined;
    if (!layer || !access?.has(layer.id)) return c.json(unknownLayer(id), 404);
    await next();
  });
}

/**
 * Routes for the schema registry and layer permissions, under /api. Changes
 * need an admin (the /api guards). A non-admin reads only the layers their
 * role can read (D-085), each with `access`: "whole" or "rows" (null for
 * admins, who read all).
 */
export function layerRoutes(
  registry: LayerRegistry,
  permissionService?: PermissionService | undefined,
): Hono<AuthEnv> {
  // Without the service a non-admin reads no layer (fail closed).
  const permissions = permissionService ?? noPermissions;
  const routes = new Hono<AuthEnv>();

  routes.onError(apiErrorResponse);

  const adminRequired = (what: string) => ({
    error: "admin_required",
    message: `Only admins can ${what}.`,
  });

  // PostGIS tables the app's role can read, with what registration needs to know.
  routes.get("/sources/postgis", async (c) => c.json({ tables: await registry.listSources() }));

  routes.get("/layers", async (c) => {
    const user = c.var.user;
    const layers = await registry.list();
    if (user.isAdmin) return c.json({ layers: layers.map((l) => ({ ...l, access: null })) });
    const access = await permissions.readAccess(user, layers);
    return c.json({
      layers: layers.flatMap((l) => {
        const a = access.get(l.id);
        return a ? [{ ...l, access: a }] : [];
      }),
    });
  });

  routes.post("/layers", async (c) => {
    const body = RegisterBody.safeParse(await c.req.json().catch(() => undefined));
    if (!body.success) {
      return c.json({ error: "invalid_body", message: z.prettifyError(body.error) }, 400);
    }
    return c.json({ layer: await registry.registerTable(body.data) }, 201);
  });

  routes.get("/layers/:id", async (c) => {
    const user = c.var.user;
    const id = c.req.param("id");
    if (user.isAdmin) return c.json({ layer: { ...(await registry.get(id)), access: null } });
    // Unknown and unreadable look the same (D-085).
    const layer = await findLayer(registry, id);
    const access = layer ? (await permissions.readAccess(user, [layer])).get(layer.id) : undefined;
    if (!layer || !access) return c.json(unknownLayer(id), 404);
    return c.json({ layer: { ...layer, access } });
  });

  routes.patch("/layers/:id", async (c) => {
    const body = UpdateBody.safeParse(await c.req.json().catch(() => undefined));
    if (!body.success) {
      return c.json({ error: "invalid_body", message: z.prettifyError(body.error) }, 400);
    }
    return c.json({ layer: await registry.update(c.req.param("id"), body.data, c.var.user.id) });
  });

  routes.delete("/layers/:id", async (c) => {
    await registry.remove(c.req.param("id"), c.var.user.id);
    return c.body(null, 204);
  });

  // The refresh action (D-051): bumps the revision so clients and caches refetch.
  routes.post("/layers/:id/refresh", async (c) =>
    c.json({ layer: await registry.refresh(c.req.param("id"), c.var.user.id) }),
  );

  // The tile cache (D-075, D-076). Admins only, reads included: the guard
  // lets any signed-in user read, so the statistics check it here.
  routes.get("/layers/:id/cache", async (c) => {
    if (!c.var.user.isAdmin) {
      return c.json(
        { error: "admin_required", message: "Only admins can see the tile cache." },
        403,
      );
    }
    return c.json({ cache: await registry.cacheStats(c.req.param("id")) });
  });

  // Emptying the cache only frees space: tiles are drawn again on request.
  routes.delete("/layers/:id/cache", async (c) => {
    const job = await registry.emptyCache(c.req.param("id"), c.var.user.id);
    return c.json({ job: jobToJson(job) }, 202);
  });

  // Published mode (D-078): a build job publishes the layer when it succeeds.
  routes.post("/layers/:id/publish", async (c) => {
    const text = await c.req.text();
    let raw: unknown = {};
    if (text.trim() !== "") {
      try {
        raw = JSON.parse(text);
      } catch {
        raw = undefined;
      }
    }
    const body = PublishBody.safeParse(raw);
    if (!body.success) {
      return c.json({ error: "invalid_body", message: z.prettifyError(body.error) }, 400);
    }
    const job = await registry.publish(c.req.param("id"), body.data, c.var.user.id);
    return c.json({ job: jobToJson(job) }, 202);
  });

  // Permissions (D-083), admins only, reads included.
  routes.get("/layers/:id/permissions", async (c) => {
    if (!c.var.user.isAdmin) return c.json(adminRequired("see permissions"), 403);
    return c.json(await permissions.forLayer(c.req.param("id")));
  });

  routes.put("/layers/:id/permissions/:roleId", async (c) => {
    if (!c.var.user.isAdmin) return c.json(adminRequired("change permissions"), 403);
    const body = PermissionBody.safeParse(await c.req.json().catch(() => undefined));
    if (!body.success) {
      return c.json({ error: "invalid_body", message: z.prettifyError(body.error) }, 400);
    }
    const permission = await permissions.put(
      c.req.param("id"),
      c.req.param("roleId"),
      body.data.rowFilter,
    );
    return c.json({ permission });
  });

  routes.delete("/layers/:id/permissions/:roleId", async (c) => {
    if (!c.var.user.isAdmin) return c.json(adminRequired("change permissions"), 403);
    await permissions.remove(c.req.param("id"), c.req.param("roleId"));
    return c.body(null, 204);
  });

  // The layer's builds and the build job to show. Admins only, like the cache.
  routes.get("/layers/:id/builds", async (c) => {
    if (!c.var.user.isAdmin) {
      return c.json({ error: "admin_required", message: "Only admins can see builds." }, 403);
    }
    return c.json(await registry.builds(c.req.param("id")));
  });

  return routes;
}
