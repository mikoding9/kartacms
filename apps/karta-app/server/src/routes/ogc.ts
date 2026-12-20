import { Hono } from "hono";

/**
 * `/ogc`: only what the OGC standards define (D-053): Tiles, Features,
 * TileJSON beside them, and styles shaped like the OGC API Styles draft.
 * The OGC API Tiles endpoints arrive in Milestone 1 step 7.
 */
export function ogcRoutes(): Hono {
  return new Hono();
}
