import { Hono } from "hono";
import { z } from "zod";
import type { AuthEnv } from "../auth/guard.js";
import { apiErrorResponse } from "../errors.js";
import { JOB_STATUSES, type JobService, jobToJson } from "../jobs/service.js";
import type { RouteDoc } from "../openapi/types.js";

const ListQuery = z.strictObject({
  status: z.enum(JOB_STATUSES).optional(),
  type: z.string().min(1).max(100).optional(),
  // Maintenance jobs (the tile-cache purge) are hidden unless asked for (D-076).
  maintenance: z
    .enum(["true", "false"])
    .transform((v) => v === "true")
    .optional(),
  limit: z.coerce.number().int().min(1).max(200).optional(),
});

/** The jobs table, read and steered from the admin panel (rule 8, D-061). */
export function jobRoutes(jobs: JobService): Hono<AuthEnv> {
  const routes = new Hono<AuthEnv>();
  routes.onError(apiErrorResponse);

  routes.get("/jobs", async (c) => {
    // Empty parameters (`?status=`) count as absent.
    const query = Object.fromEntries(Object.entries(c.req.query()).filter(([, v]) => v !== ""));
    const parsed = ListQuery.safeParse(query);
    if (!parsed.success) {
      return c.json({ error: "invalid_query", message: z.prettifyError(parsed.error) }, 400);
    }
    const rows = await jobs.list(parsed.data);
    return c.json({ jobs: rows.map(jobToJson) });
  });

  routes.get("/jobs/:id", async (c) =>
    c.json({ job: jobToJson(await jobs.get(c.req.param("id"))) }),
  );

  routes.post("/jobs/:id/retry", async (c) =>
    c.json({ job: jobToJson(await jobs.retry(c.req.param("id"))) }),
  );

  routes.post("/jobs/:id/cancel", async (c) =>
    c.json({ job: jobToJson(await jobs.cancel(c.req.param("id"))) }),
  );

  return routes;
}

/** OpenAPI descriptions of this file's routes (D-109); see src/openapi/types.ts. */
export const jobDocs: RouteDoc[] = [];
