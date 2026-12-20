import { Hono } from "hono";

/**
 * Builds the karta-app HTTP application.
 * Route groups (/api, /ogc, /pub, then the SPA fallback last) are added in
 * Milestone 1 step 4; for now only the health check exists.
 */
export function createApp(): Hono {
  const app = new Hono();
  app.get("/api/health", (c) => c.json({ status: "ok" }));
  return app;
}
