import { Hono } from "hono";
import { mountRootFiles, type PageDeps, viewerPages } from "./catalogue/pages.js";
import type { ServerRoles } from "./config.js";
import { errorJson } from "./errors.js";
import type { Metrics } from "./metrics/metrics.js";
import { rememberAsker } from "./net/asker.js";
import { type ClientAddress, connectionAddress } from "./net/client-address.js";
import { overloaded } from "./net/overload.js";
import { type ApiDeps, apiRoutes } from "./routes/api.js";
import { type OgcDeps, ogcRoutes } from "./routes/ogc.js";
import { type PubDeps, pubRoutes } from "./routes/pub.js";
import { mountSpa } from "./spa.js";
import { VERSION } from "./version.js";

export interface AppOptions {
  serverRole: ServerRoles;
  webDist?: string | undefined;
  api: ApiDeps;
  /** Public delivery on /pub: styles now; sprites, glyphs and redirects later. */
  pub: PubDeps;
  /** The tile path's dependencies (D-044). */
  ogc: OgcDeps;
  /**
   * Head tags of the viewer's pages, robots.txt and sitemap.xml (D-124). Without
   * them, the root files are not served and the viewer page goes out as built.
   */
  pages?: PageDeps | undefined;
  /** For the queue of the public queries (D-223); the connection's address by default. */
  clientAddress?: ClientAddress | undefined;
  /** `GET /api/metrics` (D-183), in every role; without it nothing is counted. */
  metrics?: Pick<Metrics, "middleware" | "handler"> | undefined;
}

/**
 * Builds the HTTP application: three route prefixes, then the SPA fallback
 * mounted last (rule 11, D-053). The role flag decides which groups exist:
 * `tiles` serves /ogc and /pub; `api` serves /api, the SPA and its root files
 * (robots.txt, sitemap.xml, D-124); `background` alone only health and metrics
 * (D-185).
 */
export function createApp(options: AppOptions): Hono {
  const app = new Hono();
  // The security policy trusts this address for scripts (D-182), so nothing that
  // isn't one may be guessed to be: tiles, exports, JSON, other people's pictures.
  app.use("*", async (c, next) => {
    await next();
    try {
      c.res.headers.set("X-Content-Type-Options", "nosniff");
    } catch {
      // A response whose headers can't be changed, such as one that was fetched.
      c.header("X-Content-Type-Options", "nosniff");
    }
  });
  // Too much to do is no fault of the server's (D-223). The rest as Hono does it.
  app.onError((error, c) => {
    if ("getResponse" in error && typeof error.getResponse === "function") {
      const answer: Response = error.getResponse();
      return c.newResponse(answer.body, answer);
    }
    const busy = overloaded(c, error);
    if (busy) {
      return /^\/(api|pub)(\/|$)/.test(c.req.path)
        ? c.json(errorJson(busy.code, busy.message), 503)
        : c.text(busy.message, 503);
    }
    console.error(error);
    return c.text("Internal Server Error", 500);
  });
  app.use("*", rememberAsker(options.clientAddress ?? connectionAddress));
  if (options.metrics) {
    app.use("*", options.metrics.middleware);
    // Before the groups: a tiles replica serves no /api, and no session is needed.
    app.get("/api/metrics", options.metrics.handler);
  }
  const { api: servesApi, tiles: servesTiles, background } = options.serverRole;
  if (background && !servesApi) {
    app.get("/api/health", (c) => c.json({ status: "ok", version: VERSION }));
  }

  // biome-ignore lint/suspicious/noExplicitAny: route groups differ only in their Env type.
  const groups: [prefix: string, routes: Hono<any>, served: boolean][] = [
    ["/api", apiRoutes(options.api), servesApi],
    ["/ogc", ogcRoutes(options.ogc), servesTiles],
    ["/pub", pubRoutes(options.pub), servesTiles],
  ];
  for (const [prefix, routes, served] of groups) {
    if (served) app.route(prefix, routes);
    // Unknown paths under a prefix get a JSON 404, never the SPA's index.html.
    // /ogc keeps its plain `not_found`; /api and /pub name what is missing (D-111).
    const notFound = served
      ? prefix === "/ogc"
        ? { error: "not_found" }
        : errorJson("route_not_found", `No such route under ${prefix}.`)
      : errorJson("not_served_by_this_replica", `This replica does not serve ${prefix}.`);
    app.all(prefix, (c) => c.json(notFound, 404));
    app.all(`${prefix}/*`, (c) => c.json(notFound, 404));
  }

  if (servesApi) {
    // The two root files search engines ask for: before the SPA fallback, also in development.
    if (options.pages) mountRootFiles(app, options.pages);
    mountSpa(app, options.webDist, options.pages ? viewerPages(options.pages) : undefined);
  } else if (!servesTiles) {
    const nothing = errorJson(
      "not_served_by_this_replica",
      "This replica works in the background and serves no pages.",
    );
    app.all("*", (c) => c.json(nothing, 404));
  }
  return app;
}
