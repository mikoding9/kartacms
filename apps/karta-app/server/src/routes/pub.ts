import { Hono } from "hono";

/**
 * `/pub`: kartaCMS's own public delivery endpoints (D-053): assembled map
 * styles, sprites, glyphs, the signed-URL redirect and the remote-layer proxy.
 */
export function pubRoutes(): Hono {
  const pub = new Hono();
  // Health check for tiles-only replicas, which do not serve /api.
  pub.get("/health", (c) => c.json({ status: "ok" }));
  return pub;
}
