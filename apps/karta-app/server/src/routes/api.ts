import { Hono } from "hono";
import type { FontService } from "../assets/fonts.js";
import type { SpriteSetService } from "../assets/sprites.js";
import {
  type AuthEnv,
  type ResolveUser,
  requireAdminForChanges,
  requireUser,
} from "../auth/guard.js";
import type { BasemapService } from "../basemaps/service.js";
import type { JobService } from "../jobs/service.js";
import type { ApiKeyService } from "../keys/service.js";
import type { MapService } from "../maps/service.js";
import type { LayerRegistry } from "../registry/layers.js";
import type { StyleService } from "../styles/service.js";
import type { TileTokenService } from "../tiles/types.js";
import type { UploadService } from "../uploads/service.js";
import { apiKeyRoutes } from "./api-keys.js";
import { assetRoutes } from "./assets.js";
import { basemapRoutes } from "./basemaps.js";
import { jobRoutes } from "./jobs.js";
import { layerRoutes } from "./layers.js";
import { mapRoutes } from "./maps.js";
import { styleRoutes } from "./styles.js";
import { keyTileTokens, tileTokenRoutes } from "./tile-tokens.js";
import { uploadRoutes } from "./uploads.js";

export interface ApiDeps {
  /** better-auth's request handler, mounted on /api/auth/*. */
  authHandler: (request: Request) => Promise<Response>;
  resolveUser: ResolveUser;
  publicAppUrl: string;
  registry: LayerRegistry;
  uploads: UploadService;
  jobs: JobService;
  tokens: TileTokenService;
  styles: StyleService;
  spriteSets: SpriteSetService;
  fonts: FontService;
  maps: MapService;
  basemaps: BasemapService;
  apiKeys: ApiKeyService;
  /**
   * Called after a successful change through /api. This replica then reloads its
   * catalog at once, so a client that has just made a map or style can use it on
   * /pub and /ogc straight away; other replicas still learn of it by NOTIFY.
   */
  onChange?: (() => void) | undefined;
  /** The clock for token expiries; tests set it. */
  now?: (() => Date) | undefined;
}

/** `/api`: the admin API and the tile-token exchange, with session auth (D-053). */
export function apiRoutes(deps: ApiDeps): Hono<AuthEnv> {
  const api = new Hono<AuthEnv>();

  // Open routes, registered before the guards.
  api.get("/health", (c) => c.json({ status: "ok" }));
  api.on(["GET", "POST"], "/auth/*", (c) => deps.authHandler(c.req.raw));
  // The tile-token exchange with an API key needs no session: with
  // `Authorization: Bearer karta_…` the key decides; without one, the request
  // goes on through the guards to the session exchange below (D-072).
  api.post("/tile-tokens", keyTileTokens(deps.tokens, deps.apiKeys, deps.now));

  // Everything below needs a signed-in user; changes need an admin.
  api.use("*", requireUser(deps.resolveUser));
  api.use("*", requireAdminForChanges(deps.publicAppUrl));
  api.use("*", async (c, next) => {
    await next();
    const change = c.req.method !== "GET" && c.req.method !== "HEAD";
    if (change && c.res.status < 400 && !c.req.path.endsWith("/tile-tokens")) deps.onChange?.();
  });

  api.get("/me", (c) => c.json({ user: c.var.user }));
  api.route("/", layerRoutes(deps.registry));
  api.route("/", styleRoutes(deps.styles));
  api.route("/", mapRoutes(deps.maps));
  api.route("/", apiKeyRoutes(deps.apiKeys));
  api.route("/", basemapRoutes(deps.basemaps));
  api.route("/", assetRoutes(deps.spriteSets, deps.fonts));
  api.route("/", uploadRoutes(deps.uploads));
  api.route("/", jobRoutes(deps.jobs));
  // Exchange a session for a short-lived tile token (D-044); open to any signed-in user.
  api.route("/", tileTokenRoutes(deps.tokens, deps.now));

  return api;
}
