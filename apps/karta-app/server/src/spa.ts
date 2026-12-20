import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { serveStatic } from "@hono/node-server/serve-static";
import type { Hono } from "hono";

/** Vite's hashed build output: the name changes whenever the content does. */
const HASHED_ASSETS = "/assets/";
const IMMUTABLE = "public, max-age=31536000, immutable";
/** index.html names the current assets, so browsers check it on every load. */
const REVALIDATE = "no-cache";

/** A client route has no file extension in its last segment; `/layers/abc` does not, `/x.js` does. */
const looksLikeFile = (path: string) => /\.[^/]+$/.test(path);

/**
 * Serves the built admin SPA, with index.html as the fallback for client-side
 * routes. Mounted last on `/*` (rule 11). In development the SPA comes from
 * Vite's dev server instead, and this answers 404.
 *
 * A missing file gets a 404, never index.html: after a deploy, a browser still
 * holding an old page asks for chunks that are gone, and HTML in their place
 * fails as a confusing script error.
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
  app.use(
    "*",
    serveStatic({
      root: webDist,
      onFound: (path, c) => {
        const hashed = path.includes(HASHED_ASSETS) && !path.endsWith("index.html");
        c.header("Cache-Control", hashed ? IMMUTABLE : REVALIDATE);
      },
    }),
  );
  app.get("*", (c) => {
    if (looksLikeFile(c.req.path)) return c.text("Not found", 404);
    c.header("Cache-Control", REVALIDATE);
    return c.html(indexHtml);
  });
}
