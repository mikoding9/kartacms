import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { serveStatic } from "@hono/node-server/serve-static";
import type { Context, Hono } from "hono";

/** Vite's hashed build output: the name changes whenever the content does. */
const HASHED_ASSETS = "/assets/";
const IMMUTABLE = "public, max-age=31536000, immutable";
/** index.html names the current assets, so browsers check it on every load. */
const REVALIDATE = "no-cache";

/** A client route has no file extension in its last segment; `/layers/abc` does not, `/x.js` does. */
const looksLikeFile = (path: string) => /\.[^/]+$/.test(path);

/** The shared map viewer's routes (D-073): `/m/<slug>`. */
const VIEWER_PREFIX = "/m/";

/**
 * Framing (D-073): only the viewer may be embedded by other sites; the admin
 * SPA never, which guards against clickjacking. No other CSP yet.
 */
export const VIEWER_FRAMING = { "Content-Security-Policy": "frame-ancestors *" };
export const ADMIN_FRAMING = {
  "Content-Security-Policy": "frame-ancestors 'none'",
  "X-Frame-Options": "DENY",
};

function setHeaders(c: Context, headers: Record<string, string>): void {
  for (const [name, value] of Object.entries(headers)) c.header(name, value);
}

/**
 * Serves the built admin SPA, with index.html as the fallback for client-side
 * routes, and the shared map viewer, viewer.html for `/m/*` (D-073). Mounted
 * last on `/*` (rule 11). In development both come from Vite's dev server
 * instead, and this answers 404.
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
  const viewerFile = join(webDist, "viewer.html");
  const viewerHtml = existsSync(viewerFile) ? readFileSync(viewerFile, "utf8") : undefined;
  app.use(
    "*",
    serveStatic({
      root: webDist,
      onFound: (path, c) => {
        const hashed =
          path.includes(HASHED_ASSETS) && !path.endsWith("index.html") && !path.endsWith(".html");
        c.header("Cache-Control", hashed ? IMMUTABLE : REVALIDATE);
        // The HTML pages themselves, when asked for by name or as "/".
        if (path.endsWith("viewer.html")) setHeaders(c, VIEWER_FRAMING);
        else if (path.endsWith(".html")) setHeaders(c, ADMIN_FRAMING);
      },
    }),
  );
  // The viewer for /m/<slug>; /m and /m/ alone get its "not available" page with a 404.
  app.get("/m", (c) => viewer(c, 404));
  app.get(`${VIEWER_PREFIX}*`, (c) => {
    if (looksLikeFile(c.req.path)) return c.text("Not found", 404);
    return viewer(c, c.req.path === VIEWER_PREFIX ? 404 : 200);
  });
  app.get("*", (c) => {
    if (looksLikeFile(c.req.path)) return c.text("Not found", 404);
    c.header("Cache-Control", REVALIDATE);
    setHeaders(c, ADMIN_FRAMING);
    return c.html(indexHtml);
  });

  function viewer(c: Context, status: 200 | 404) {
    if (viewerHtml === undefined) {
      return c.text("The map viewer is not built here.", 404);
    }
    c.header("Cache-Control", REVALIDATE);
    setHeaders(c, VIEWER_FRAMING);
    return c.html(viewerHtml, status);
  }
}
