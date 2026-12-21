import { Hono } from "hono";
import type { FontService } from "../assets/fonts.js";
import type { SpriteSetService } from "../assets/sprites.js";
import {
  type AuthEnv,
  type ResolveUser,
  requireAdminForChanges,
  requireUser,
} from "../auth/guard.js";
import type { JobService } from "../jobs/service.js";
import type { LayerRegistry } from "../registry/layers.js";
import type { StyleService } from "../styles/service.js";
import type { TileTokenService } from "../tiles/types.js";
import type { UploadService } from "../uploads/service.js";
import { assetRoutes } from "./assets.js";
import { jobRoutes } from "./jobs.js";
import { layerRoutes } from "./layers.js";
import { styleRoutes } from "./styles.js";
import { tileTokenRoutes } from "./tile-tokens.js";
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
}

/** `/api`: the admin API and the tile-token exchange, with session auth (D-053). */
export function apiRoutes(deps: ApiDeps): Hono<AuthEnv> {
  const api = new Hono<AuthEnv>();

  // Open routes, registered before the guards.
  api.get("/health", (c) => c.json({ status: "ok" }));
  api.on(["GET", "POST"], "/auth/*", (c) => deps.authHandler(c.req.raw));

  // Everything below needs a signed-in user; changes need an admin.
  api.use("*", requireUser(deps.resolveUser));
  api.use("*", requireAdminForChanges(deps.publicAppUrl));

  api.get("/me", (c) => c.json({ user: c.var.user }));
  api.route("/", layerRoutes(deps.registry));
  api.route("/", styleRoutes(deps.styles));
  api.route("/", assetRoutes(deps.spriteSets, deps.fonts));
  api.route("/", uploadRoutes(deps.uploads));
  api.route("/", jobRoutes(deps.jobs));
  // Exchange a session for a short-lived tile token (D-044); open to any signed-in user.
  api.route("/", tileTokenRoutes(deps.tokens));

  return api;
}
