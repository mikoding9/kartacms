import { Hono } from "hono";
import { z } from "zod";
import { type AuthEnv, adminOnly } from "../auth/guard.js";
import { ApiError, apiErrorResponse } from "../errors.js";
import type { RouteDoc } from "../openapi/types.js";
import { MAX_ROLE_NAME, type RoleService } from "../roles/service.js";

const name = z.string().trim().min(1).max(MAX_ROLE_NAME);

const CreateBody = z.strictObject({ name, isAdmin: z.boolean().optional() });

/** The admin flag is fixed at creation (D-083): a body naming it is refused. */
const PatchBody = z.strictObject({ name });

async function parse<T>(schema: z.ZodType<T>, c: { req: { json(): Promise<unknown> } }) {
  const parsed = schema.safeParse(await c.req.json().catch(() => undefined));
  if (!parsed.success) throw new ApiError(400, "invalid_body", z.prettifyError(parsed.error));
  return parsed.data;
}

/** Roles (D-083), admin only, reads included. */
export function roleRoutes(roles: RoleService): Hono<AuthEnv> {
  const routes = new Hono<AuthEnv>();
  routes.onError(apiErrorResponse);
  routes.use("/roles", adminOnly);
  routes.use("/roles/*", adminOnly);

  routes.get("/roles", async (c) => c.json({ roles: await roles.list() }));

  routes.post("/roles", async (c) => {
    const body = await parse(CreateBody, c);
    return c.json({ role: await roles.create(body) }, 201);
  });

  routes.patch("/roles/:id", async (c) => {
    const body = await parse(PatchBody, c);
    return c.json({ role: await roles.rename(c.req.param("id"), body.name) });
  });

  routes.delete("/roles/:id", async (c) => {
    await roles.remove(c.req.param("id"));
    return c.body(null, 204);
  });

  routes.get("/roles/:id/permissions", async (c) =>
    c.json({ permissions: await roles.permissions(c.req.param("id")) }),
  );

  return routes;
}

/** OpenAPI descriptions of this file's routes (D-109); see src/openapi/types.ts. */
export const roleDocs: RouteDoc[] = [];
