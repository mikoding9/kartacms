import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { z } from "zod";
import type { AuthEnv } from "../auth/guard.js";
import { apiErrorResponse } from "../errors.js";
import type { RouteDoc } from "../openapi/types.js";
import { MAX_STYLE_NAME, type StyleService } from "../styles/service.js";

/** A style document is small; 2 MB leaves room for big rule sets. */
const MAX_STYLE_BODY = 2 * 1024 * 1024;

const name = z.string().trim().min(1).max(MAX_STYLE_NAME);

const CreateBody = z.strictObject({
  name,
  spec: z.unknown().optional(),
  copyFrom: z.string().min(1).optional(),
});

const UpdateBody = z.strictObject({
  name: name.optional(),
  spec: z.unknown().optional(),
});

const Classes = z.coerce.number().int().min(2).max(10).default(5);

const invalidBody = (error: z.ZodError) => ({
  error: "invalid_body",
  message: z.prettifyError(error),
});

/**
 * A layer's styles (D-062) and the attribute statistics for the visual
 * editor, under /api. Reads need a signed-in user; changes need an admin (the
 * /api guards).
 */
export function styleRoutes(styles: StyleService): Hono<AuthEnv> {
  const routes = new Hono<AuthEnv>();
  routes.onError(apiErrorResponse);
  const limit = bodyLimit({
    maxSize: MAX_STYLE_BODY,
    onError: (c) =>
      c.json({ error: "invalid_body", message: "The style is larger than 2 MB." }, 413),
  });
  routes.use("/layers/:id/styles", limit);
  routes.use("/layers/:id/styles/*", limit);

  routes.get("/layers/:id/styles", async (c) =>
    c.json({ styles: await styles.list(c.req.param("id")) }),
  );

  routes.post("/layers/:id/styles", async (c) => {
    const body = CreateBody.safeParse(await c.req.json().catch(() => undefined));
    if (!body.success) return c.json(invalidBody(body.error), 400);
    const style = await styles.create(c.req.param("id"), body.data);
    return c.json({ style }, 201);
  });

  routes.get("/layers/:id/styles/:styleId", async (c) =>
    c.json({ style: await styles.get(c.req.param("id"), c.req.param("styleId")) }),
  );

  routes.patch("/layers/:id/styles/:styleId", async (c) => {
    const body = UpdateBody.safeParse(await c.req.json().catch(() => undefined));
    if (!body.success) return c.json(invalidBody(body.error), 400);
    const style = await styles.update(c.req.param("id"), c.req.param("styleId"), body.data);
    return c.json({ style });
  });

  routes.delete("/layers/:id/styles/:styleId", async (c) => {
    await styles.remove(c.req.param("id"), c.req.param("styleId"));
    return c.body(null, 204);
  });

  routes.post("/layers/:id/styles/:styleId/default", async (c) =>
    c.json({ layer: await styles.setDefault(c.req.param("id"), c.req.param("styleId")) }),
  );

  routes.get("/layers/:id/attributes/:name/stats", async (c) => {
    const classes = Classes.safeParse(c.req.query("classes"));
    if (!classes.success) {
      return c.json(
        { error: "invalid_query", message: "classes must be an integer from 2 to 10." },
        400,
      );
    }
    return c.json(
      await styles.attributeStats(c.req.param("id"), c.req.param("name"), classes.data),
    );
  });

  return routes;
}

/** OpenAPI descriptions of this file's routes (D-109); see src/openapi/types.ts. */
export const styleDocs: RouteDoc[] = [];
