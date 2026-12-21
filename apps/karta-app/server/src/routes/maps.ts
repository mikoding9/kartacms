import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { createMiddleware } from "hono/factory";
import { z } from "zod";
import type { AuthEnv } from "../auth/guard.js";
import { apiErrorResponse } from "../errors.js";
import {
  MAP_SLUG,
  MAX_MAP_DESCRIPTION,
  MAX_MAP_LAYERS,
  MAX_MAP_SLUG,
  MAX_MAP_TITLE,
  type MapService,
} from "../maps/service.js";

/** Web Mercator's latitude limit, as the contract rounds it. */
const MAX_LAT = 85.06;

const title = z.string().trim().min(1).max(MAX_MAP_TITLE);
const description = z
  .string()
  .max(MAX_MAP_DESCRIPTION)
  .transform((v) => v.trim() || null)
  .nullable();
const slug = z.string().max(MAX_MAP_SLUG).regex(MAP_SLUG, "lower case letters, digits and dashes");
const id = z.string().min(1).max(100);

export const MapView = z.strictObject({
  center: z.tuple([z.number().min(-180).max(180), z.number().min(-MAX_LAT).max(MAX_LAT)]),
  zoom: z.number().min(0).max(24),
  bearing: z.number().min(-180).max(180),
  pitch: z.number().min(0).max(85),
});

/** One layer of a saved map. Read-only fields of responses (layer, styleName) are ignored. */
const MapLayer = z.object({
  layerId: id,
  styleId: id.nullable(),
  visible: z.boolean(),
  opacity: z.number().min(0).max(1),
});

export const CreateBody = z.strictObject({
  title,
  description: description.optional(),
  layerIds: z.array(id).max(MAX_MAP_LAYERS).optional(),
});

/** The editor's Save (D-069). Other fields of a map response are ignored. */
export const ReplaceBody = z
  .object({
    revision: z.number().int().min(1),
    slug,
    title,
    description: description.optional(),
    basemapId: id.nullable(),
    noBasemap: z.boolean(),
    // Ignored: visibility is set on its own, POST /maps/:id/visibility (D-071).
    visibility: z.unknown().optional(),
    view: MapView.nullable(),
    layers: z.array(MapLayer).max(MAX_MAP_LAYERS),
  })
  .refine((b) => !(b.noBasemap && b.basemapId !== null), {
    message: "noBasemap and a basemapId cannot go together",
    path: ["basemapId"],
  });

export const PatchBody = z.strictObject({
  title: title.optional(),
  description: description.optional(),
  slug: slug.optional(),
});

const DuplicateBody = z.strictObject({ title: title.optional() });

const VisibilityBody = z.strictObject({ visibility: z.enum(["public", "private"]) });

const invalidBody = (error: z.ZodError) => ({
  error: "invalid_body",
  message: z.prettifyError(error),
});

/** Maps are admin-only in Milestone 4, reads included (D-067). */
const adminOnly = createMiddleware<AuthEnv>(async (c, next) => {
  if (!c.var.user.isAdmin) return c.json({ error: "admin_required" }, 403);
  await next();
});

/** Saved maps (D-026, D-067 to D-069), under /api. */
export function mapRoutes(maps: MapService): Hono<AuthEnv> {
  const routes = new Hono<AuthEnv>();
  routes.onError(apiErrorResponse);
  const limit = bodyLimit({
    maxSize: 1024 * 1024,
    onError: (c) => c.json({ error: "invalid_body", message: "The map is larger than 1 MB." }, 413),
  });
  for (const path of ["/maps", "/maps/*", "/layers/:id/maps"]) routes.use(path, adminOnly);
  routes.use("/maps", limit);
  routes.use("/maps/*", limit);

  routes.get("/maps", async (c) => c.json({ maps: await maps.list() }));

  routes.post("/maps", async (c) => {
    const body = CreateBody.safeParse(await c.req.json().catch(() => undefined));
    if (!body.success) return c.json(invalidBody(body.error), 400);
    return c.json({ map: await maps.create(body.data, c.var.user.id) }, 201);
  });

  routes.get("/maps/:id", async (c) => c.json({ map: await maps.get(c.req.param("id")) }));

  routes.put("/maps/:id", async (c) => {
    const body = ReplaceBody.safeParse(await c.req.json().catch(() => undefined));
    if (!body.success) return c.json(invalidBody(body.error), 400);
    const { visibility: _, description = null, ...doc } = body.data;
    return c.json({ map: await maps.replace(c.req.param("id"), { ...doc, description }) });
  });

  routes.patch("/maps/:id", async (c) => {
    const body = PatchBody.safeParse(await c.req.json().catch(() => undefined));
    if (!body.success) return c.json(invalidBody(body.error), 400);
    return c.json({ map: await maps.update(c.req.param("id"), body.data) });
  });

  routes.post("/maps/:id/duplicate", async (c) => {
    // An empty body is fine: the title then defaults to "<title> (copy)".
    const raw = await c.req.text();
    let json: unknown = {};
    try {
      json = raw.trim() ? JSON.parse(raw) : {};
    } catch {
      json = undefined;
    }
    const body = DuplicateBody.safeParse(json);
    if (!body.success) return c.json(invalidBody(body.error), 400);
    const map = await maps.duplicate(c.req.param("id"), body.data.title, c.var.user.id);
    return c.json({ map }, 201);
  });

  // Sharing (D-071): not part of the editor's draft, so no revision check.
  routes.post("/maps/:id/visibility", async (c) => {
    const body = VisibilityBody.safeParse(await c.req.json().catch(() => undefined));
    if (!body.success) return c.json(invalidBody(body.error), 400);
    return c.json({ map: await maps.setVisibility(c.req.param("id"), body.data.visibility) });
  });

  routes.delete("/maps/:id", async (c) => {
    await maps.remove(c.req.param("id"));
    return c.body(null, 204);
  });

  // For the layer's delete dialog: the maps it will be removed from.
  routes.get("/layers/:id/maps", async (c) =>
    c.json({ maps: await maps.usingLayer(c.req.param("id")) }),
  );

  return routes;
}
