import { Hono } from "hono";
import { z } from "zod";
import type { AuthEnv } from "../auth/guard.js";
import { apiErrorResponse } from "../errors.js";
import { jobToJson } from "../jobs/service.js";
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
});

// Range and whole numbers are the registry's check (invalid_max_zoom).
const PublishBody = z.strictObject({ maxZoom: z.number().optional() });

/**
 * Admin routes for the schema registry, under /api. Reads need a signed-in
 * user; changes need an admin (the /api guards).
 */
export function layerRoutes(registry: LayerRegistry): Hono<AuthEnv> {
  const routes = new Hono<AuthEnv>();

  routes.onError(apiErrorResponse);

  // PostGIS tables the app's role can read, with what registration needs to know.
  routes.get("/sources/postgis", async (c) => c.json({ tables: await registry.listSources() }));

  routes.get("/layers", async (c) => c.json({ layers: await registry.list() }));

  routes.post("/layers", async (c) => {
    const body = RegisterBody.safeParse(await c.req.json().catch(() => undefined));
    if (!body.success) {
      return c.json({ error: "invalid_body", message: z.prettifyError(body.error) }, 400);
    }
    return c.json({ layer: await registry.registerTable(body.data) }, 201);
  });

  routes.get("/layers/:id", async (c) => c.json({ layer: await registry.get(c.req.param("id")) }));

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

  // The layer's builds and the build job to show. Admins only, like the cache.
  routes.get("/layers/:id/builds", async (c) => {
    if (!c.var.user.isAdmin) {
      return c.json({ error: "admin_required", message: "Only admins can see builds." }, 403);
    }
    return c.json(await registry.builds(c.req.param("id")));
  });

  return routes;
}
