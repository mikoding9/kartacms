import { Hono } from "hono";
import { z } from "zod";
import type { AuthEnv } from "../auth/guard.js";
import { ApiError, apiErrorResponse } from "../errors.js";
import { EXPORT_FORMATS, type ExportService } from "../exports/service.js";
import type { RouteDoc } from "../openapi/types.js";

const finite = z.number().refine(Number.isFinite, "must be a finite number");

/** The filter part of `ExportRequest` (D-098). */
const FilterFields = {
  area: z
    .strictObject({ bbox: z.tuple([finite, finite, finite, finite]) })
    .nullable()
    .optional(),
  filters: z
    .array(
      z.strictObject({
        attribute: z.string().min(1).max(63),
        op: z.enum(["eq", "contains"]),
        value: z.union([z.string().max(1000), finite, z.boolean()]),
      }),
    )
    .max(50)
    .optional(),
};

/** `ExportRequest` (contract: section 2). */
const ExportBody = z.strictObject({
  format: z.enum(EXPORT_FORMATS),
  crs: z.string().max(20).nullable().optional(),
  attributes: z.array(z.string().min(1).max(63)).max(1600).nullable().optional(),
  ...FilterFields,
});

/** The estimate takes the same body; only the filters count. */
const EstimateBody = ExportBody.partial({ format: true });

async function parse<T>(schema: z.ZodType<T>, c: { req: { text(): Promise<string> } }) {
  const text = await c.req.text();
  let raw: unknown;
  try {
    raw = text.trim() === "" ? {} : JSON.parse(text);
  } catch {
    raw = undefined;
  }
  const parsed = schema.safeParse(raw);
  if (!parsed.success) throw new ApiError(400, "invalid_body", z.prettifyError(parsed.error));
  return parsed.data;
}

const withoutNulls = <T extends { area?: unknown }>(body: T) => ({
  ...body,
  area: body.area ?? undefined,
});

/**
 * Exports (D-097 to D-100), under /api, for any signed-in user: the service
 * checks that they may export the layer, and that an export is their own
 * (admins: any). The original file of an uploaded layer is for admins (D-101).
 */
export function exportRoutes(exports: ExportService): Hono<AuthEnv> {
  const routes = new Hono<AuthEnv>();
  routes.onError(apiErrorResponse);

  routes.post("/layers/:id/exports/estimate", async (c) => {
    const body = await parse(EstimateBody, c);
    const exact = c.req.query("exact") === "true";
    return c.json(await exports.estimate(c.var.user, c.req.param("id"), withoutNulls(body), exact));
  });

  routes.post("/layers/:id/exports", async (c) => {
    const body = await parse(ExportBody, c);
    const created = await exports.create(c.var.user, c.req.param("id"), withoutNulls(body));
    return c.json({ export: created }, 202);
  });

  routes.get("/layers/:id/upload/download", async (c) => {
    const url = await exports.originalUploadUrl(c.var.user, c.req.param("id"));
    c.header("Cache-Control", "private, no-store");
    return c.redirect(url, 302);
  });

  // A raster layer's COG (D-105): rights checked on each request, never stored.
  routes.get("/layers/:id/cog/download", async (c) => {
    const url = await exports.cogDownloadUrl(c.var.user, c.req.param("id"));
    c.header("Cache-Control", "private, no-store");
    return c.redirect(url, 302);
  });

  routes.get("/exports", async (c) =>
    c.json({ exports: await exports.list(c.var.user, { all: c.req.query("all") === "true" }) }),
  );

  routes.get("/exports/:id", async (c) =>
    c.json({ export: await exports.get(c.var.user, c.req.param("id")) }),
  );

  routes.post("/exports/:id/cancel", async (c) =>
    c.json({ export: await exports.cancel(c.var.user, c.req.param("id")) }),
  );

  routes.delete("/exports/:id", async (c) => {
    await exports.remove(c.var.user, c.req.param("id"));
    return c.body(null, 204);
  });

  // Each download checks the rights again, so the redirect is never stored (D-100).
  routes.get("/exports/:id/download", async (c) => {
    const url = await exports.downloadUrl(c.var.user, c.req.param("id"));
    c.header("Cache-Control", "private, no-store");
    return c.redirect(url, 302);
  });

  return routes;
}

/** OpenAPI descriptions of this file's routes (D-109); see src/openapi/types.ts. */
export const exportDocs: RouteDoc[] = [];
