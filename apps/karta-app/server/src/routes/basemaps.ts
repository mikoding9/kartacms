import { Hono } from "hono";
import { z } from "zod";
import type { AuthEnv } from "../auth/guard.js";
import type { BasemapService } from "../basemaps/service.js";
import { apiErrorResponse } from "../errors.js";
import type { RouteDoc } from "../openapi/types.js";

const name = z.string().trim().min(1).max(100);
const type = z.enum(["vector_style", "raster_tiles"]);
const url = z
  .string()
  .trim()
  .max(2000)
  .refine((v) => {
    try {
      const u = new URL(v);
      return u.protocol === "http:" || u.protocol === "https:";
    } catch {
      return false;
    }
  }, "an http or https URL");
const attribution = z
  .string()
  .max(1000)
  .transform((v) => v.trim() || null)
  .nullable();

export const CreateBasemapBody = z.strictObject({
  name,
  type,
  url,
  attribution: attribution.optional(),
});

export const UpdateBasemapBody = z.strictObject({
  name: name.optional(),
  type: type.optional(),
  url: url.optional(),
  attribution: attribution.optional(),
});

export const CheckBasemapBody = z.strictObject({ type, url });

const invalidBody = (error: z.ZodError) => ({
  error: "invalid_body",
  message: z.prettifyError(error),
});

/**
 * Basemaps (D-046, D-070), under /api. The list is open to any signed-in
 * user (the layer preview's picker); changes and the check need an admin
 * (the /api guards).
 */
export function basemapRoutes(basemaps: BasemapService): Hono<AuthEnv> {
  const routes = new Hono<AuthEnv>();
  routes.onError(apiErrorResponse);

  routes.get("/basemaps", async (c) => c.json({ basemaps: await basemaps.list() }));

  // Registered before /basemaps/:id routes, so "check" is never taken for an id.
  routes.post("/basemaps/check", async (c) => {
    const body = CheckBasemapBody.safeParse(await c.req.json().catch(() => undefined));
    if (!body.success) return c.json(invalidBody(body.error), 400);
    const result = await basemaps.check(body.data.type, body.data.url);
    if (!result.ok) return c.json({ error: result.error, message: result.message }, 422);
    return c.json(result);
  });

  routes.post("/basemaps", async (c) => {
    const body = CreateBasemapBody.safeParse(await c.req.json().catch(() => undefined));
    if (!body.success) return c.json(invalidBody(body.error), 400);
    return c.json({ basemap: await basemaps.create(body.data) }, 201);
  });

  routes.patch("/basemaps/:id", async (c) => {
    const body = UpdateBasemapBody.safeParse(await c.req.json().catch(() => undefined));
    if (!body.success) return c.json(invalidBody(body.error), 400);
    return c.json({ basemap: await basemaps.update(c.req.param("id"), body.data) });
  });

  routes.delete("/basemaps/:id", async (c) => {
    await basemaps.remove(c.req.param("id"));
    return c.body(null, 204);
  });

  routes.post("/basemaps/:id/default", async (c) =>
    c.json({ basemap: await basemaps.setDefault(c.req.param("id")) }),
  );

  return routes;
}

/** OpenAPI descriptions of this file's routes (D-109); see src/openapi/types.ts. */
export const basemapDocs: RouteDoc[] = [];
