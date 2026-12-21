import { Hono } from "hono";
import { z } from "zod";
import type { AuthEnv } from "../auth/guard.js";
import { apiErrorResponse } from "../errors.js";
import type { RouteDoc } from "../openapi/types.js";
import { MAX_PARTS_PER_CALL, type UploadService } from "../uploads/service.js";

const CreateBody = z.strictObject({
  filename: z.string().trim().min(1).max(255),
  size: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
  contentType: z.string().max(255),
});

const PartsBody = z.strictObject({
  partNumbers: z.array(z.number().int().min(1).max(10_000)).min(1).max(MAX_PARTS_PER_CALL),
});

const CompleteBody = z.strictObject({
  parts: z
    .array(
      z.strictObject({
        partNumber: z.number().int().min(1).max(10_000),
        etag: z.string().min(1).max(200),
      }),
    )
    .max(10_000)
    .optional(),
  // D-106: a zip is vector unless the panel says raster; raster extensions are raster.
  kind: z.enum(["vector", "raster"]).optional(),
});

const invalidBody = (error: z.ZodError) => ({
  error: "invalid_body",
  message: z.prettifyError(error),
});

/**
 * Browser uploads straight to storage (D-060), under /api. Reads need a
 * signed-in user; changes need an admin (the /api guards).
 */
export function uploadRoutes(uploads: UploadService): Hono<AuthEnv> {
  const routes = new Hono<AuthEnv>();
  routes.onError(apiErrorResponse);

  routes.get("/uploads/settings", (c) => c.json(uploads.settings()));

  routes.get("/uploads", async (c) => c.json({ uploads: await uploads.list() }));

  routes.post("/uploads", async (c) => {
    const body = CreateBody.safeParse(await c.req.json().catch(() => undefined));
    if (!body.success) return c.json(invalidBody(body.error), 400);
    return c.json(await uploads.create(body.data, c.var.user.id), 201);
  });

  routes.get("/uploads/:id", async (c) => c.json(await uploads.get(c.req.param("id"))));

  routes.post("/uploads/:id/parts", async (c) => {
    const body = PartsBody.safeParse(await c.req.json().catch(() => undefined));
    if (!body.success) return c.json(invalidBody(body.error), 400);
    return c.json({ parts: await uploads.signParts(c.req.param("id"), body.data.partNumbers) });
  });

  routes.post("/uploads/:id/complete", async (c) => {
    // An empty body is fine for a single PUT.
    const raw = await c.req.text();
    let json: unknown;
    try {
      json = raw.trim() === "" ? {} : JSON.parse(raw);
    } catch {
      json = undefined;
    }
    const body = CompleteBody.safeParse(json);
    if (!body.success) return c.json(invalidBody(body.error), 400);
    return c.json(
      await uploads.complete(c.req.param("id"), body.data.parts, c.var.user.id, body.data.kind),
    );
  });

  routes.post("/uploads/:id/abort", async (c) =>
    c.json({ upload: await uploads.abort(c.req.param("id")) }),
  );

  return routes;
}

/** OpenAPI descriptions of this file's routes (D-109); see src/openapi/types.ts. */
export const uploadDocs: RouteDoc[] = [];
