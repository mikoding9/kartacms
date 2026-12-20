import { Hono } from "hono";

/** `/api`: the admin API and the tile-token exchange, with session auth (D-053). */
export function apiRoutes(): Hono {
  const api = new Hono();
  api.get("/health", (c) => c.json({ status: "ok" }));
  return api;
}
