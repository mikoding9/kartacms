import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { serveStatic } from "@hono/node-server/serve-static";
import type { Context, Hono } from "hono";
import { injectHead, injectOpening, type ViewerPageResolver } from "./catalogue/pages.js";
import { pagePolicy } from "./csp.js";

/** Vite's hashed build output: the name changes whenever the content does. */
const HASHED_ASSETS = "/assets/";
const IMMUTABLE = "public, max-age=31536000, immutable";
/** index.html names the current assets, so browsers check it on every load. */
const REVALIDATE = "no-cache";

/** A client route has no file extension in its last segment; `/layers/abc` does not, `/x.js` does. */
const looksLikeFile = (path: string) => /\.[^/]+$/.test(path);

/** The shared map viewer's routes (D-073): `/m/<slug>`. */
const VIEWER_PREFIX = "/m/";
/** The preview of a draft (D-207): the same page, for those who may edit the map. */
const PREVIEW_PREFIX = "/preview/";
/** The public catalogue's pages (D-122), part of the viewer page too. */
const EXPLORE = "/explore";

/** Basemap providers may ask which site it is, but never get to know which page (D-223). */
const REFERRER = { "Referrer-Policy": "strict-origin-when-cross-origin" };

/**
 * The security headers of a page (D-182). Only the viewer may be embedded by
 * other sites; the admin SPA never, which guards against clickjacking (D-073).
 */
const viewerHeaders = (html: string) => ({
  "Content-Security-Policy": pagePolicy(html, "*"),
  ...REFERRER,
});
const adminHeaders = (html: string) => ({
  "Content-Security-Policy": pagePolicy(html, "'none'"),
  "X-Frame-Options": "DENY",
  // A site that opened it keeps no hold on its window. Browsers heed this over HTTPS
  // and on localhost only.
  "Cross-Origin-Opener-Policy": "same-origin",
  ...REFERRER,
});

function setHeaders(c: Context, headers: Record<string, string>): void {
  for (const [name, value] of Object.entries(headers)) c.header(name, value);
}

/**
 * Serves the built admin SPA, with index.html as the fallback for client-side
 * routes, and the shared map viewer, viewer.html for `/m/*` (D-073) and the
 * catalogue's `/explore` and `/explore/*` (D-122). Mounted last on `/*`
 * (rule 11). In development both come from Vite's dev server instead, and
 * this answers 404.
 *
 * With `pages`, viewer.html gets its head tags and status per page (D-124):
 * `/explore*` is 404 while the catalogue is off, and an unknown layer is 404.
 *
 * A missing file gets a 404, never index.html: after a deploy, a browser still
 * holding an old page asks for chunks that are gone, and HTML in their place
 * fails as a confusing script error.
 */
export function mountSpa(
  app: Hono,
  webDist: string | undefined,
  pages?: ViewerPageResolver | undefined,
): void {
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
  // Worked out once, from the files as built: the head tags added later hold no script.
  const adminPage = adminHeaders(indexHtml);
  const viewerPage = viewerHeaders(viewerHtml ?? "");
  // It reads with a session, so it is not for frames.
  const previewPage = adminHeaders(viewerHtml ?? "");
  app.use(
    "*",
    serveStatic({
      root: webDist,
      // The Brotli copies of the build's own files (web/vite.config.ts).
      precompressed: true,
      onFound: (path, c) => {
        const hashed =
          path.includes(HASHED_ASSETS) && !path.endsWith("index.html") && !path.endsWith(".html");
        c.header("Cache-Control", hashed ? IMMUTABLE : REVALIDATE);
        // The HTML pages themselves, when asked for by name or as "/".
        if (path.endsWith("viewer.html")) setHeaders(c, viewerPage);
        else if (path.endsWith(".html")) setHeaders(c, adminPage);
      },
    }),
  );
  // The viewer for /m/<slug>; /m and /m/ alone get its "not available" page with a 404.
  app.get("/m", (c) => viewer(c, 404));
  app.get(`${VIEWER_PREFIX}*`, (c) => {
    if (looksLikeFile(c.req.path)) return c.text("Not found", 404);
    return viewer(c, c.req.path === VIEWER_PREFIX ? 404 : 200);
  });
  // The catalogue's pages; without `pages` (tests) they are served as found.
  app.get(EXPLORE, (c) => viewer(c, 200));
  app.get(`${EXPLORE}/*`, (c) => {
    if (looksLikeFile(c.req.path)) return c.text("Not found", 404);
    return viewer(c, 200);
  });
  app.get(`${PREVIEW_PREFIX}*`, (c) => {
    if (looksLikeFile(c.req.path)) return c.text("Not found", 404);
    if (viewerHtml === undefined) return c.text("The map viewer is not built here.", 404);
    c.header("Cache-Control", REVALIDATE);
    c.header("X-Robots-Tag", "noindex");
    setHeaders(c, previewPage);
    return c.html(viewerHtml);
  });
  app.get("*", (c) => {
    if (looksLikeFile(c.req.path)) return c.text("Not found", 404);
    c.header("Cache-Control", REVALIDATE);
    setHeaders(c, adminPage);
    return c.html(indexHtml);
  });

  async function viewer(c: Context, status: 200 | 404) {
    if (viewerHtml === undefined) {
      return c.text("The map viewer is not built here.", 404);
    }
    c.header("Cache-Control", REVALIDATE);
    setHeaders(c, viewerPage);
    if (!pages) return c.html(viewerHtml, status);
    const page = await pages(c.req.path);
    // /m and /m/ stay 404 whatever the page says.
    const html = injectOpening(injectHead(viewerHtml, page.head), page.opening);
    return c.html(html, status === 404 ? 404 : page.status);
  }
}
