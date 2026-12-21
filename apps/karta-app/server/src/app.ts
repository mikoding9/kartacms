import { Hono } from "hono";
import type { ServerRole } from "./config.js";
import { errorJson } from "./errors.js";
import { type ApiDeps, apiRoutes } from "./routes/api.js";
import { type OgcDeps, ogcRoutes } from "./routes/ogc.js";
import { type PubDeps, pubRoutes } from "./routes/pub.js";
import { mountSpa } from "./spa.js";

export interface AppOptions {
  serverRole: ServerRole;
  webDist?: string | undefined;
  api: ApiDeps;
  /** Public delivery on /pub: styles now; sprites, glyphs and redirects later. */
  pub: PubDeps;
  /** The tile path's dependencies (D-044). */
  ogc: OgcDeps;
}

/**
 * Builds the HTTP application: three route prefixes, then the SPA fallback
 * mounted last (rule 11, D-053). The role flag decides which groups exist:
 * `tiles` serves /ogc and /pub; `api` serves /api and the SPA; `all` both.
 */
export function createApp(options: AppOptions): Hono {
  const app = new Hono();
  const servesApi = options.serverRole !== "tiles";
  const servesTiles = options.serverRole !== "api";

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

  if (servesApi) mountSpa(app, options.webDist);
  return app;
}
