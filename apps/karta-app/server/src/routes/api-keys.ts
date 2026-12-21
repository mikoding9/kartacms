import { Hono } from "hono";
import { createMiddleware } from "hono/factory";
import { z } from "zod";
import type { AuthEnv } from "../auth/guard.js";
import { ApiError, apiErrorResponse } from "../errors.js";
import type { ApiKeyService } from "../keys/service.js";

/** The longest expiry a key can be given at creation. */
const MAX_EXPIRY_YEARS = 5;

const CreateBody = z.strictObject({
  name: z.string().trim().min(1).max(100),
  expiresAt: z.iso.datetime({ offset: true }).nullable().optional(),
});

const ListQuery = z.strictObject({
  kind: z.enum(["map", "personal"]).optional(),
  mapId: z.string().min(1).max(100).optional(),
  status: z.enum(["active", "expired", "revoked"]).optional(),
});

/** Keys are admin-only, reads included (D-072). */
const adminOnly = createMiddleware<AuthEnv>(async (c, next) => {
  if (!c.var.user.isAdmin) return c.json({ error: "admin_required" }, 403);
  await next();
});

/** The expiry as a Date: in the future, at most five years ahead. */
export function parseExpiry(value: string | null | undefined, now: Date): Date | null {
  if (value === null || value === undefined) return null;
  const at = new Date(value);
  const limit = new Date(now);
  limit.setUTCFullYear(limit.getUTCFullYear() + MAX_EXPIRY_YEARS);
  if (Number.isNaN(at.getTime()) || at.getTime() <= now.getTime()) {
    throw new ApiError(400, "invalid_body", "expiresAt must be in the future.");
  }
  if (at.getTime() > limit.getTime()) {
    throw new ApiError(
      400,
      "invalid_body",
      `expiresAt must be at most ${MAX_EXPIRY_YEARS} years ahead.`,
    );
  }
  return at;
}

/** API keys (D-072) under /api: list, create (shown once), revoke. */
export function apiKeyRoutes(
  keys: ApiKeyService,
  now: () => Date = () => new Date(),
): Hono<AuthEnv> {
  const routes = new Hono<AuthEnv>();
  routes.onError(apiErrorResponse);
  for (const path of ["/api-keys", "/api-keys/*", "/maps/:id/keys"]) routes.use(path, adminOnly);

  async function body(c: { req: { json(): Promise<unknown> } }) {
    const parsed = CreateBody.safeParse(await c.req.json().catch(() => undefined));
    if (!parsed.success) {
      throw new ApiError(400, "invalid_body", z.prettifyError(parsed.error));
    }
    return { name: parsed.data.name, expiresAt: parseExpiry(parsed.data.expiresAt, now()) };
  }

  routes.get("/api-keys", async (c) => {
    const query = Object.fromEntries(Object.entries(c.req.query()).filter(([, v]) => v !== ""));
    const parsed = ListQuery.safeParse(query);
    if (!parsed.success) {
      return c.json({ error: "invalid_query", message: z.prettifyError(parsed.error) }, 400);
    }
    return c.json({ keys: await keys.list(parsed.data) });
  });

  routes.post("/api-keys", async (c) => {
    const input = await body(c);
    return c.json(await keys.createPersonalKey(input, c.var.user.id), 201);
  });

  routes.post("/api-keys/:id/revoke", async (c) =>
    c.json({ key: await keys.revoke(c.req.param("id")) }),
  );

  routes.post("/maps/:id/keys", async (c) => {
    const input = await body(c);
    return c.json(await keys.createMapKey(c.req.param("id"), input, c.var.user.id), 201);
  });

  return routes;
}
