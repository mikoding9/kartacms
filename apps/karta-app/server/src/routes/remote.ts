import { Hono } from "hono";
import { z } from "zod";
import type { AuthEnv } from "../auth/guard.js";
import { apiErrorResponse } from "../errors.js";
import type { RouteDoc } from "../openapi/types.js";
import { REMOTE_PROTOCOLS, RemoteOptions, RemoteRuleSchema } from "../remote/options.js";
import { type RemoteService, remoteJson } from "../remote/service.js";
import { layerJson } from "./layers.js";

const protocol = z
  .enum(REMOTE_PROTOCOLS as [string, ...string[]])
  .transform((p) => p as (typeof REMOTE_PROTOCOLS)[number]);
const url = z.string().trim().min(1).max(4000);
// At most 10 each is the service's check (invalid_rules), with a plain message.
const rules = z.array(RemoteRuleSchema).max(50);
const secret = z.string().min(1).max(4000);

const ProbeBody = z.strictObject({
  protocol,
  url,
  options: RemoteOptions.optional(),
  proxy: z.boolean().optional(),
  headerRules: rules.optional(),
  queryRules: rules.optional(),
  secret: secret.optional(),
  layerId: z.uuid().optional(),
});

const CreateBody = z.strictObject({
  title: z.string().trim().min(1).max(200),
  protocol,
  url,
  options: RemoteOptions.default({}),
  proxy: z.boolean().default(false),
  headerRules: rules.default([]),
  queryRules: rules.default([]),
  secret: secret.optional(),
});

const PatchBody = z.strictObject({
  url: url.optional(),
  options: RemoteOptions.optional(),
  proxy: z.boolean().optional(),
  headerRules: rules.optional(),
  queryRules: rules.optional(),
  secret: secret.nullable().optional(),
});

/** A zod error without the values sent: a secret never comes back in a message. */
function invalidBody(error: z.ZodError) {
  const problems = error.issues.slice(0, 10).map((i) => {
    const path = i.path.join(".") || "body";
    return path === "secret"
      ? "secret: must be a string of 1 to 4000 characters"
      : `${path}: ${i.message}`;
  });
  return { error: "invalid_body", message: problems.join("\n") };
}

/**
 * Remote layers (D-091), under /api. Admins only: the /api guards refuse
 * other users' changes, and the probe is a POST.
 */
export function remoteRoutes(service: RemoteService): Hono<AuthEnv> {
  const routes = new Hono<AuthEnv>();
  routes.onError(apiErrorResponse);

  const adminRequired = { error: "admin_required", message: "Only admins can do this." };

  routes.post("/remote/probe", async (c) => {
    if (!c.var.user.isAdmin) return c.json(adminRequired, 403);
    const body = ProbeBody.safeParse(await c.req.json().catch(() => undefined));
    if (!body.success) return c.json(invalidBody(body.error), 400);
    return c.json(await service.probe(body.data));
  });

  routes.post("/layers/remote", async (c) => {
    if (!c.var.user.isAdmin) return c.json(adminRequired, 403);
    const body = CreateBody.safeParse(await c.req.json().catch(() => undefined));
    if (!body.success) return c.json(invalidBody(body.error), 400);
    const { layer, remote, probe, warnings } = await service.create(body.data);
    return c.json(
      {
        layer: { ...layerJson(layer), remote: remoteJson(remote, true), access: null },
        probe,
        warnings,
      },
      201,
    );
  });

  routes.patch("/layers/:id/remote", async (c) => {
    if (!c.var.user.isAdmin) return c.json(adminRequired, 403);
    const body = PatchBody.safeParse(await c.req.json().catch(() => undefined));
    if (!body.success) return c.json(invalidBody(body.error), 400);
    const { layer, remote, probe, warnings, removed } = await service.update(
      c.req.param("id"),
      body.data,
    );
    return c.json({
      layer: { ...layerJson(layer), remote: remoteJson(remote, true), access: null },
      probe,
      warnings,
      removed,
    });
  });

  return routes;
}

/** OpenAPI descriptions of this file's routes (D-109); see src/openapi/types.ts. */
export const remoteDocs: RouteDoc[] = [];
