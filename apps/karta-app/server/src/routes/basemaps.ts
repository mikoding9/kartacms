import { Hono } from "hono";
import { z } from "zod";
import type { AuthEnv } from "../auth/guard.js";
import type { BasemapService } from "../basemaps/service.js";
import { apiErrorResponse } from "../errors.js";
import { named, Timestamp, Uuid } from "../openapi/schemas.js";
import type { ErrorDoc, RouteDoc } from "../openapi/types.js";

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

// --- OpenAPI (D-109) -----------------------------------------------------------------

/** A basemap as the API returns it (`BasemapJson`). */
export const BasemapSchema = named(
  "Basemap",
  "A background map: a MapLibre style URL or a raster tile URL template.",
  z.strictObject({
    id: Uuid,
    name: z.string(),
    type: z.enum(["vector_style", "raster_tiles"]).meta({
      description:
        "vector_style: `url` is a MapLibre style document; raster_tiles: `url` is a tile template with {z}, {x} and {y} (or {-y}).",
    }),
    url: z.string(),
    attribution: z.string().nullable(),
    isDefault: z.boolean().meta({
      description: "The instance default, used by maps that choose none. Exactly one.",
    }),
    createdAt: Timestamp,
    updatedAt: Timestamp,
    thumbnailUrl: z.string().nullable().meta({
      description:
        "`/api/basemaps/<id>/thumbnail?v=<thumbnail id>`, its picture for the admin panel; null for none. A new type or URL removes it.",
    }),
    usedBy: z.number().int().meta({ description: "Maps that chose this basemap." }),
  }),
);

const OneBasemap = z.strictObject({ basemap: BasemapSchema });

const basemapNotFound: ErrorDoc = {
  status: 404,
  code: "basemap_not_found",
  when: "No such basemap.",
};
const nameTaken: ErrorDoc = {
  status: 409,
  code: "basemap_name_taken",
  when: "Another basemap has this name.",
};
const checkFailed: ErrorDoc[] = [
  {
    status: 422,
    code: "invalid_basemap",
    when: "The URL does not give a valid MapLibre style, or is not a tile template whose tile 0/0/0 is an image.",
  },
  { status: 422, code: "basemap_unreachable", when: "The URL could not be fetched." },
];

/** OpenAPI descriptions of this file's routes (D-109); see src/openapi/types.ts. */
export const basemapDocs: RouteDoc[] = [
  {
    method: "get",
    path: "/basemaps",
    operationId: "listBasemaps",
    tag: "Basemaps",
    summary: "List basemaps",
    auth: "user",
    stability: "stable",
    responses: {
      200: {
        description: "The basemaps: the default first, then by name.",
        schema: z.strictObject({ basemaps: z.array(BasemapSchema) }),
      },
    },
  },
  {
    method: "post",
    path: "/basemaps/check",
    operationId: "checkBasemap",
    tag: "Basemaps",
    summary: "Check a basemap URL",
    description:
      "Fetches the style, or tile 0/0/0 of the template, as saving would, and reports the style's name and attribution. The request goes through the outbound guard: private addresses are refused.",
    auth: "admin",
    stability: "internal",
    body: CheckBasemapBody,
    responses: {
      200: {
        description: "The URL works.",
        schema: z.strictObject({
          ok: z.literal(true),
          name: z.string().optional().meta({ description: "The style's name, if it has one." }),
          attribution: z.string().optional().meta({
            description: "The attributions of the style's sources, joined.",
          }),
        }),
      },
    },
    errors: checkFailed,
  },
  {
    method: "post",
    path: "/basemaps",
    operationId: "createBasemap",
    tag: "Basemaps",
    summary: "Add a basemap",
    description:
      "The URL is checked first, as `POST /basemaps/check` does. The first basemap becomes the default.",
    auth: "admin",
    stability: "stable",
    body: CreateBasemapBody,
    responses: { 201: { description: "The basemap.", schema: OneBasemap } },
    errors: [nameTaken, ...checkFailed],
  },
  {
    method: "patch",
    path: "/basemaps/:id",
    operationId: "updateBasemap",
    tag: "Basemaps",
    summary: "Change a basemap",
    description:
      "A new type or URL is checked first. Maps using the basemap pick up the change; a changed style document at the same URL is picked up within the style cache's lifetime.",
    auth: "admin",
    stability: "stable",
    params: { id: "The basemap's id." },
    body: UpdateBasemapBody,
    responses: { 200: { description: "The basemap.", schema: OneBasemap } },
    errors: [basemapNotFound, nameTaken, ...checkFailed],
  },
  {
    method: "delete",
    path: "/basemaps/:id",
    operationId: "deleteBasemap",
    tag: "Basemaps",
    summary: "Delete a basemap",
    description: "Maps that chose it fall back to the default.",
    auth: "admin",
    stability: "stable",
    params: { id: "The basemap's id." },
    responses: { 204: { description: "Deleted." } },
    errors: [
      basemapNotFound,
      {
        status: 409,
        code: "basemap_is_default",
        when: "It is the default; make another basemap the default first.",
      },
    ],
  },
  {
    method: "post",
    path: "/basemaps/:id/default",
    operationId: "setDefaultBasemap",
    tag: "Basemaps",
    summary: "Make a basemap the default",
    description:
      "The previous default stops being one. Maps that chose no basemap use the new one.",
    auth: "admin",
    stability: "stable",
    params: { id: "The basemap's id." },
    responses: { 200: { description: "The new default.", schema: OneBasemap } },
    errors: [basemapNotFound],
  },
];
