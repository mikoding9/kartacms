import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { serveStatic } from "@hono/node-server/serve-static";
import type { Hono } from "hono";

/**
 * Serves the built admin SPA, with index.html as the fallback for client-side
 * routes. Mounted last on `/*` (rule 11). In development the SPA comes from
 * Vite's dev server instead, and this answers 404.
 */
export function mountSpa(app: Hono, webDist: string | undefined): void {
  const indexFile = webDist ? join(webDist, "index.html") : undefined;
  if (!webDist || !indexFile || !existsSync(indexFile)) {
    app.get("*", (c) =>
      c.text("The admin SPA is not built here. In development, use the Vite dev server.", 404),
    );
    return;
  }
  const indexHtml = readFileSync(indexFile, "utf8");
  app.use("*", serveStatic({ root: webDist }));
  app.get("*", (c) => c.html(indexHtml));
}
