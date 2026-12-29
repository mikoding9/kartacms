import { Hono } from "hono";
import { llmsTxt } from "./agents/llms.js";
import { mountRootFiles, type PageDeps, viewerPages } from "./catalogue/pages.js";
import type { ServerRoles } from "./config.js";
import { errorJson, noSuchRoute } from "./errors.js";
import type { HatchetTokenNotice } from "./jobs/hatchet-token.js";
import type { Metrics } from "./metrics/metrics.js";
import { rememberAsker } from "./net/asker.js";
import { type ClientAddress, connectionAddress } from "./net/client-address.js";
import { overloaded } from "./net/overload.js";
import { errorForLog } from "./reason.js";
import { type ApiDeps, apiRoutes } from "./routes/api.js";
import { type OgcDeps, ogcFailure, ogcRoutes } from "./routes/ogc.js";
import { type PubDeps, pubRoutes } from "./routes/pub.js";
import { mountSpa } from "./spa.js";
import type { StorageHealth } from "./storage/health.js";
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
  /** What the storage key may do (D-221), for the health routes of every role. */
  storageHealth?: (() => StorageHealth) | undefined;
  /** That Hatchet's token ends (D-223), for `GET /api/health`. */
  hatchetToken?: (() => HatchetTokenNotice | null) | undefined;
  /** `GET /api/metrics` (D-183), in every role; without it nothing is counted. */
  metrics?: Pick<Metrics, "middleware" | "handler"> | undefined;
}

const isPublicRoute = (path: string) => /^\/(ogc|pub)(\/|$)/.test(path);

const INTERNAL_ERROR =
  "Something went wrong on the server. Try again in a moment. If it goes on, ask whoever runs this server to look in its log.";

/**
 * Builds the HTTP application: three route prefixes, then the SPA fallback
 * mounted last (rule 11, D-053). The role flag decides which groups exist:
 * `tiles` serves /ogc and /pub; `api` serves /api, the SPA and its root files
 * (robots.txt, sitemap.xml, D-124; llms.txt, D-244); `background` alone only health and metrics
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
  app.use("*", async (c, next) => {
    // PostgreSQL has no text with a NUL, so no address of ours holds one (D-223).
    if (c.req.url.includes("%00")) {
      const message = "The address holds a NUL character (%00).";
      return c.json(
        c.req.path.startsWith("/ogc")
          ? { code: "InvalidParameterValue", description: message }
          : errorJson("invalid_address", message),
        400,
      );
    }
    await next();
    // A cache may keep a 404 that says nothing of it, also for whom the layer opens later (D-223).
    if (c.res.status >= 400 && isPublicRoute(c.req.path) && !c.res.headers.has("Cache-Control")) {
      c.header("Cache-Control", "no-store");
    }
  });
  // What nobody expected: ApiErrors and the errors of /ogc's routes are answered before this
  // (rule 11). What fails before a request reaches /ogc's routes gets their answer here.
  app.onError((error, c) => {
    if ("getResponse" in error && typeof error.getResponse === "function") {
      const answer: Response = error.getResponse();
      return c.newResponse(answer.body, answer);
    }
    if (/^\/ogc(\/|$)/.test(c.req.path)) return ogcFailure(c, error);
    const busy = overloaded(c, error);
    if (busy) {
      return /^\/(api|pub)(\/|$)/.test(c.req.path)
        ? c.json(errorJson(busy.code, busy.message), 503)
        : c.text(busy.message, 503);
    }
    console.error(`[karta-app] ${errorForLog(error)}`);
    return /^\/(api|pub)(\/|$)/.test(c.req.path)
      ? c.json(errorJson("internal_error", INTERNAL_ERROR), 500)
      : c.text("Internal Server Error", 500);
  });
  app.use("*", rememberAsker(options.clientAddress ?? connectionAddress));
  if (options.metrics) {
    app.use("*", options.metrics.middleware);
    // Before the groups: a tiles replica serves no /api, and no session is needed.
    app.get("/api/metrics", options.metrics.handler);
  }
  const { api: servesApi, tiles: servesTiles, background } = options.serverRole;
  const { storageHealth, hatchetToken } = options;
  if (background && !servesApi) {
    app.get("/api/health", (c) =>
      c.json({
        status: "ok",
        version: VERSION,
        storage: storageHealth?.(),
        hatchetToken: hatchetToken?.() ?? null,
      }),
    );
  }

  // biome-ignore lint/suspicious/noExplicitAny: route groups differ only in their Env type.
  const groups: [prefix: string, routes: Hono<any>, served: boolean][] = [
    ["/api", apiRoutes({ ...options.api, storageHealth, hatchetToken }), servesApi],
    ["/ogc", ogcRoutes(options.ogc), servesTiles],
    ["/pub", pubRoutes({ ...options.pub, storageHealth }), servesTiles],
  ];
  for (const [prefix, routes, served] of groups) {
    if (served) app.route(prefix, routes);
    // Unknown paths under a prefix get a JSON 404, never the SPA's index.html.
    // /ogc answers in OGC's own shape, as for its other errors (D-111, D-220).
    const missing = served
      ? noSuchRoute(prefix)
      : errorJson("not_served_by_this_replica", `This replica does not serve ${prefix}.`);
    const notFound =
      prefix === "/ogc"
        ? { code: served ? "NotFound" : missing.error, description: missing.message }
        : missing;
    app.all(prefix, (c) => c.json(notFound, 404));
    app.all(`${prefix}/*`, (c) => c.json(notFound, 404));
  }

  if (servesApi) {
    // The root files that search engines and AI agents ask for: before the SPA fallback,
    // also in development.
    app.get("/llms.txt", (c) => {
      c.header("Cache-Control", "public, max-age=300");
      return c.text(llmsTxt(options.api.publicAppUrl));
    });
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
