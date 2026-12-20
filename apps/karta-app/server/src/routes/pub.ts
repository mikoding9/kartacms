import { Hono } from "hono";

/**
 * `/pub`: kartaCMS's own public delivery endpoints (D-053): assembled map
 * styles, sprites, glyphs, the signed-URL redirect and the remote-layer proxy.
 */
export function pubRoutes(deps: { catalog: { listening: boolean } }): Hono {
  const pub = new Hono();
  // Health check for tiles-only replicas, which do not serve /api. "reconnecting"
  // is not a failure: the catalog's TTL still bounds staleness meanwhile.
  pub.get("/health", (c) =>
    c.json({ status: "ok", catalog: deps.catalog.listening ? "listening" : "reconnecting" }),
  );
  return pub;
}
