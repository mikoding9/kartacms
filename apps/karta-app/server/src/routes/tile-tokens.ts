import { Hono } from "hono";
import { z } from "zod";
import type { AuthEnv } from "../auth/guard.js";
import type { TileTokenService } from "../tiles/types.js";

const ExchangeBody = z.strictObject({
  layers: z.array(z.uuid()).max(500).optional(),
});

/**
 * The tile-token exchange (D-044), under /api after the session guard: a
 * session becomes a short-lived tile token, so sessions never reach the tile
 * path. This is where the database lookup happens (the session guard).
 */
export function tileTokenRoutes(
  tokens: TileTokenService,
  now: () => Date = () => new Date(),
): Hono<AuthEnv> {
  const routes = new Hono<AuthEnv>();

  routes.post("/tile-tokens", async (c) => {
    const text = await c.req.text();
    let json: unknown = {};
    if (text.trim() !== "") {
      try {
        json = JSON.parse(text);
      } catch {
        return c.json({ error: "invalid_body", message: "body is not valid JSON" }, 400);
      }
    }
    const body = ExchangeBody.safeParse(json);
    if (!body.success) {
      return c.json({ error: "invalid_body", message: z.prettifyError(body.error) }, 400);
    }

    const user = c.var.user;
    const layers = body.data.layers;
    const issued = await tokens.issue(
      layers === undefined
        ? { sub: user.id, role: user.roleId, admin: user.isAdmin }
        : { sub: user.id, role: user.roleId, admin: user.isAdmin, layers: [...new Set(layers)] },
    );
    const expiresIn = Math.max(
      0,
      Math.round((issued.expiresAt.getTime() - now().getTime()) / 1000),
    );
    c.header("Cache-Control", "no-store");
    return c.json({ token: issued.token, expiresAt: issued.expiresAt.toISOString(), expiresIn });
  });

  return routes;
}
