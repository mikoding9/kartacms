import { Hono } from "hono";
import type { FontService } from "../assets/fonts.js";
import type { SpriteSetService } from "../assets/sprites.js";
import type { AttachmentImportService } from "../attachments/imports.js";
import type { AttachmentService } from "../attachments/service.js";
import type { AuditService } from "../audit/service.js";
import { auditTrail } from "../audit/trail.js";
import {
  type AuthEnv,
  guardApi,
  keyGate,
  personResolver,
  type ResolveUser,
  refuseKeyInUrl,
  requireUser,
} from "../auth/guard.js";
import type { BackgroundStatusService } from "../background/status.js";
import type { BasemapService } from "../basemaps/service.js";
import type { CatalogSnapshot } from "../catalog/cache.js";
import type { CatalogueService } from "../catalogue/service.js";
import type { SettingsService } from "../catalogue/settings.js";
import type { ThumbnailService } from "../catalogue/thumbnails.js";
import { guardHtml } from "../csp.js";
import type { FindCoordinateSystems } from "../data/crs.js";
import type { DataService } from "../data/service.js";
import type { TotalsService } from "../data/totals.js";
import type { FeatureEditService } from "../data/write.js";
import { apiErrorResponse } from "../errors.js";
import type { ExportService } from "../exports/service.js";
import type { JobEventSource } from "../jobs/events.js";
import type { JobService } from "../jobs/service.js";
import type { ApiKeyService } from "../keys/service.js";
import type { DraftEventSource } from "../maps/draft-events.js";
import type { MapDraftService } from "../maps/drafts.js";
import type { MapImageService } from "../maps/images.js";
import { teamUnreadableLayers, unreadableLayers } from "../maps/readable.js";
import type { MapService } from "../maps/service.js";
import type { MapVersionService } from "../maps/versions.js";
import { featureBodyLimit, generalBodyLimit } from "../net/body-limit.js";
import { type ClientAddress, connectionAddress } from "../net/client-address.js";
import { type RateLimits, rateLimited } from "../net/rate-limit.js";
import { limitGuessing } from "../net/sign-in-limit.js";
import type { NoticeSource } from "../notices/events.js";
import { API_GROUP, groupDocument } from "../openapi/groups.js";
import type { PermissionService } from "../permissions/service.js";
import type { RecipeService } from "../recipes/service.js";
import type { FieldChangeService } from "../registry/field-changes.js";
import type { LayerRegistry } from "../registry/layers.js";
import type { TableEditingService } from "../registry/table-editing.js";
import type { RemoteService } from "../remote/service.js";
import type { SampleService } from "../sample/service.js";
import type { ScheduleService } from "../schedules/service.js";
import type { StatsService } from "../stats/service.js";
import type { StorageHealth } from "../storage/health.js";
import type { Storage } from "../storage/types.js";
import type { MapStyles } from "../styles/map-style.js";
import type { StyleService } from "../styles/service.js";
import type { TeamService } from "../teams/service.js";
import type { TileTokenService } from "../tiles/types.js";
import type { UploadService } from "../uploads/service.js";
import type { PersonDataService } from "../users/deletion.js";
import type { NamePeople } from "../users/names.js";
import type { UserService } from "../users/service.js";
import { VERSION } from "../version.js";
import type { WebhookService } from "../webhooks/service.js";
import { agentRoutes } from "./agents.js";
import { apiKeyRoutes } from "./api-keys.js";
import { assetRoutes } from "./assets.js";
import { attachmentImportRoutes } from "./attachment-imports.js";
import { attachmentRoutes } from "./attachments.js";
import { auditRoutes } from "./audit.js";
import { backgroundRoutes } from "./background.js";
import { basemapRoutes } from "./basemaps.js";
import { coordinateSystemRoutes } from "./coordinate-systems.js";
import { eventRoutes } from "./events.js";
import { exportRoutes } from "./exports.js";
import { itemRoutes } from "./items.js";
import { jobRoutes } from "./jobs.js";
import { layerFieldRoutes } from "./layer-fields.js";
import { layerPresenter, layerReadGuard, layerRightOf, layerRoutes } from "./layers.js";
import { mapDraftRoutes } from "./map-drafts.js";
import { mapImageRoutes } from "./map-images.js";
import { mapVersionRoutes } from "./map-versions.js";
import { mapRoutes } from "./maps.js";
import { mcpGate, mcpRoute } from "./mcp.js";
import { recipeRoutes } from "./recipes.js";
import { remoteRoutes } from "./remote.js";
import { sampleRoutes } from "./sample.js";
import { scheduleRoutes } from "./schedules.js";
import { settingsRoutes } from "./settings.js";
import { statsRoutes } from "./stats.js";
import { type StorageDeps, storageRoutes } from "./storage.js";
import { styleRoutes } from "./styles.js";
import { tableEditingRoutes } from "./table-editing.js";
import { teamRoutes } from "./teams.js";
import { thumbnailRoutes } from "./thumbnails.js";
import { mapKeyTileTokens, tileTokenRoutes } from "./tile-tokens.js";
import { uploadRoutes } from "./uploads.js";
import { invitationRoutes, meRoutes, passwordResetRoutes, userRoutes } from "./users.js";
import { webhookRoutes } from "./webhooks.js";

export interface ApiDeps {
  /** better-auth's request handler, mounted on /api/auth/*. */
  authHandler: (request: Request) => Promise<Response>;
  resolveUser: ResolveUser;
  publicAppUrl: string;
  registry: LayerRegistry;
  /** Field changes and empty layers (D-178, D-179); without it, neither is possible. */
  fields?: FieldChangeService | undefined;
  /** Unlocking registered tables for editing (D-192). */
  tableEditing?: TableEditingService | undefined;
  uploads: UploadService;
  /** To choose the system of a file (D-281); without it, its route answers 503. */
  coordinateSystems?: FindCoordinateSystems | undefined;
  jobs: JobService;
  /** Job changes for `GET /api/events` (D-145); without it the stream sends only pings. */
  events?: JobEventSource | undefined;
  /** What the bell should ask for again, on the same stream (D-278). */
  notices?: NoticeSource | undefined;
  tokens: TileTokenService;
  styles: StyleService;
  spriteSets: SpriteSetService;
  fonts: FontService;
  maps: MapService;
  /** Drafts and what their preview reads (D-207); without them, their routes answer 503. */
  mapDrafts?: MapDraftService | undefined;
  /** Earlier versions of maps (D-217); without them, their routes answer 503. */
  mapVersions?: MapVersionService | undefined;
  /** "Try it with sample data" (D-219); without it, its routes answer 503. */
  sample?: SampleService | undefined;
  draftEvents?: DraftEventSource | undefined;
  /** Numbers and charts on a map's page (D-211). */
  totals?: TotalsService | undefined;
  mapStyles?: MapStyles | undefined;
  basemaps: BasemapService;
  apiKeys: ApiKeyService;
  users: UserService;
  /** What is a person's alone, and deleting it with them (D-197); without it, 503. */
  personData?: PersonDataService | undefined;
  teams: TeamService;
  /** Layer permissions (D-083); without it a non-admin reads no layer. */
  permissions?: PermissionService | undefined;
  /**
   * The catalog, for what a non-admin's teams read (D-085), judged as on the
   * tile path. Without one, a non-admin reads no private layer.
   */
  catalog?: { current(): Promise<CatalogSnapshot> } | undefined;
  /**
   * Called after a successful change through /api. This replica then reloads its
   * catalog at once, so a client that has just made a map or style can use it on
   * /pub and /ogc straight away; other replicas still learn of it by NOTIFY.
   */
  onChange?: (() => void) | undefined;
  /**
   * The data service (D-087): the item API and the feature settings. Without
   * it no layer has items, and no column can be picked as feature id or time.
   */
  data?: DataService | undefined;
  /** Feature editing and the edit log (D-125, D-128); without it, nothing can be edited. */
  edits?: FeatureEditService | undefined;
  /** Photos and PDFs on features (D-186); without it, their routes answer 503. */
  attachments?: AttachmentService | undefined;
  /** Many of them from a zip (D-190); without it, its routes answer 503. */
  attachmentImports?: AttachmentImportService | undefined;
  /** Exports (D-097 to D-101); without it, nothing can be exported. */
  exports?: ExportService | undefined;
  /** Remote layers (D-091); without it, none can be added or changed. */
  remote?: RemoteService | undefined;
  /** Layers made from other layers (D-253); without it, their routes answer 503. */
  recipes?: RecipeService | undefined;
  /** Layers' schedules (D-176); without it, their routes answer 503. */
  schedules?: ScheduleService | undefined;
  /** When the background work last ran (D-185); without it, its route answers 503. */
  background?: BackgroundStatusService | undefined;
  /** What the installation stores (D-263); without it there is no such route. */
  storageUse?: StorageDeps | undefined;
  /** The names of people that a caller may see (D-220); without it, only their own. */
  people?: NamePeople | undefined;
  /** The clock for token expiries; tests set it. */
  now?: (() => Date) | undefined;
  /** What the storage key may do (D-221), for health. app.ts passes it. */
  storageHealth?: (() => StorageHealth) | undefined;
  /** Email is on (D-120): health says so, and forgot password works. Off by default. */
  email?: boolean | undefined;
  /** Single sign-on (D-137): health names the provider for the sign-in button. */
  sso?: { type: "oidc" | "github" | "oauth2"; name: string; createsAccounts: boolean } | undefined;
  /**
   * Rate limits on sign-in, the auth endpoints and forgot password (D-121).
   * main.ts always passes them; tests that sign in often leave them out.
   */
  rateLimits?: RateLimits | undefined;
  /** The client address the limits key on; the connection's by default (D-121). */
  clientAddress?: ClientAddress | undefined;
  /** For work done after the answer, such as forgot password's email. */
  log?: ((message: string) => void) | undefined;
  /** Instance settings (D-122); without them, the settings routes answer 503. */
  settings?: SettingsService | undefined;
  /** For the catalogue setting's counts of public items (D-122). */
  catalogue?: Pick<CatalogueService, "publicCounts" | "search" | "featured"> | undefined;
  /** The dashboard's figures (D-145); without it, styles count 0 and admin figures are null. */
  stats?: StatsService | undefined;
  /** Thumbnails of maps and layers (D-123); without it, they answer 503. */
  thumbnails?: ThumbnailService | undefined;
  /** Pictures on maps' pages (D-203); without it, they answer 503. */
  mapImages?: MapImageService | undefined;
  /** Where the catalogue's own pictures are (D-199); without it, their routes answer 503. */
  catalogueStorage?: Pick<Storage, "get" | "head" | "put"> | undefined;
  /** The audit log (D-145); without it, changes are not recorded and the list is empty. */
  audit?: AuditService | undefined;
  /** Webhooks (D-177); without it, their routes answer 503. */
  webhooks?: WebhookService | undefined;
}

/** `/api`: the admin API and the tile-token exchange, with a session or an API key (D-053, D-172). */
export function apiRoutes(deps: ApiDeps): Hono<AuthEnv> {
  const api = new Hono<AuthEnv>();
  // An ApiError from a guard or a group without its own handler is still `{error, message}`.
  api.onError(apiErrorResponse);

  api.use("*", refuseKeyInUrl);
  api.use("*", generalBodyLimit());
  // Open routes, registered before the guards.
  api.get("/health", async (c) =>
    c.json({
      status: "ok",
      version: VERSION,
      email: deps.email === true,
      sso: deps.sso ?? null,
      catalogue: await publicCatalogue(deps.settings),
      storage: deps.storageHealth?.(),
    }),
  );
  // The admin API's OpenAPI document is public (D-108).
  api.get("/openapi.json", (c) => c.json(groupDocument(API_GROUP, deps.publicAppUrl)));
  api.use("/mcp", mcpGate(deps.publicAppUrl));
  // The same for everyone, and nothing about what is on this server (D-244).
  api.route("/", agentRoutes(deps.publicAppUrl));
  // better-auth's own limiter is off; this one keys on the address rule of D-121.
  const limits = deps.rateLimits;
  const addressOf = deps.clientAddress ?? connectionAddress;
  // Before everything that has a session, sign-in included (D-172). Bad keys have
  // a limit of their own; a good key is never held up by them.
  api.use(
    "*",
    keyGate(deps.apiKeys, (c) => {
      const decision = limits?.badKeys.hit(addressOf(c));
      return decision?.ok === false ? rateLimited(c, decision.retryAfterSeconds) : undefined;
    }),
  );
  if (limits) {
    api.post("/auth/*", async (c, next) => {
      const limiter = /\/auth\/sign-in(\/|$)/.test(c.req.path) ? limits.signIn : limits.auth;
      const decision = limiter.hit(addressOf(c));
      if (!decision.ok) return rateLimited(c, decision.retryAfterSeconds);
      await next();
    });
    api.post("/auth/sign-in/email", limitGuessing(limits, addressOf));
  }
  api.on(["GET", "POST"], "/auth/*", async (c) => guardHtml(await deps.authHandler(c.req.raw)));
  // A map key has no user: its exchange comes before the guards (D-072).
  api.post("/tile-tokens", mapKeyTileTokens(deps.tokens, deps.now));
  const log = deps.log ?? ((message: string) => console.warn(`[karta-app] ${message}`));
  // Before the session is looked at: only a key counts here (D-245).
  api.post(
    "/mcp",
    mcpRoute({
      api,
      publicAppUrl: deps.publicAppUrl,
      catalog: deps.catalog,
      writes: limits?.mcpWrites,
      log,
    }),
  );
  // Invite and reset links: the user has no session yet (D-082).
  api.route(
    "/",
    invitationRoutes(deps.users, {
      limits,
      clientAddress: addressOf,
      audit: deps.audit,
      log: deps.log,
    }),
  );
  // Forgot password (D-120): no session either.
  api.route(
    "/",
    passwordResetRoutes(deps.users, {
      email: deps.email === true,
      limits,
      clientAddress: addressOf,
      log: deps.log,
    }),
  );

  // Everything below needs a signed-in user; what else each route needs is in
  // auth/requirements.ts, applied by guardApi (D-171).
  api.use("*", requireUser(deps.resolveUser));
  api.use("*", guardApi(deps.publicAppUrl, layerRightOf(deps.registry, deps.permissions)));
  api.use("*", featureBodyLimit());
  api.use("*", async (c, next) => {
    await next();
    const change = c.req.method !== "GET" && c.req.method !== "HEAD";
    // Neither is in the catalog.
    const elsewhere = /\/(tile-tokens|draft|camera|images)$/.test(c.req.path);
    if (change && c.res.status < 400 && !elsewhere) deps.onChange?.();
  });
  if (deps.audit) api.use("*", auditTrail(deps.audit, log));

  api.route("/", meRoutes(deps.users, deps.settings));
  // A layer a non-admin cannot read, and its styles, answer 404 (D-085).
  const readable = layerReadGuard(deps.registry, deps.permissions);
  api.use("/layers/:id/styles", readable);
  api.use("/layers/:id/styles/*", readable);
  // The item API (D-090): any signed-in user who reads the layer, row rule applied;
  // editing for those with write (D-125).
  api.route(
    "/",
    itemRoutes({ data: deps.data, catalog: deps.catalog, edits: deps.edits, now: deps.now }),
  );
  api.route("/", attachmentRoutes(deps.attachments));
  api.route("/", attachmentImportRoutes(deps.attachmentImports));
  // The one layer object of every response holding a layer (D-111).
  const present = layerPresenter(deps.registry, deps.permissions, deps.remote);
  if (deps.remote) api.route("/", remoteRoutes(deps.remote, present));
  if (deps.exports) api.route("/", exportRoutes(deps.exports));
  if (deps.fields) api.route("/", layerFieldRoutes(deps.fields, deps.people));
  if (deps.tableEditing) api.route("/", tableEditingRoutes(deps.tableEditing));
  // Before the map routes: the thumbnail's own body limit applies first (D-123).
  api.route("/", mapImageRoutes(deps.mapImages, unreadableLayers(deps.catalog, deps.now)));
  api.route("/", thumbnailRoutes(deps.thumbnails, unreadableLayers(deps.catalog, deps.now)));
  api.route(
    "/",
    layerRoutes(
      deps.registry,
      deps.permissions,
      deps.data,
      deps.remote,
      deps.uploads,
      deps.people,
      deps.styles,
    ),
  );
  api.route("/", recipeRoutes(deps.recipes, deps.people));
  api.route("/", scheduleRoutes(deps.schedules));
  api.route("/", styleRoutes(deps.styles, present));
  api.route(
    "/",
    mapRoutes(
      deps.maps,
      unreadableLayers(deps.catalog, deps.now),
      teamUnreadableLayers(deps.catalog, deps.now),
    ),
  );
  api.route(
    "/",
    mapVersionRoutes(deps.maps, deps.mapVersions, unreadableLayers(deps.catalog, deps.now)),
  );
  api.route(
    "/",
    mapDraftRoutes({
      drafts: deps.mapDrafts,
      events: deps.draftEvents,
      mapStyles: deps.mapStyles,
      totals: deps.totals,
      catalog: deps.catalog,
      unreadable: unreadableLayers(deps.catalog, deps.now),
      personNow: personResolver(deps.resolveUser, deps.apiKeys),
      now: deps.now,
    }),
  );
  api.route("/", sampleRoutes(deps.sample, unreadableLayers(deps.catalog, deps.now)));
  api.route("/", apiKeyRoutes(deps.apiKeys));
  api.route("/", statsRoutes({ ...deps, unreadable: unreadableLayers(deps.catalog, deps.now) }));
  api.route("/", backgroundRoutes(deps.background));
  api.route("/", storageRoutes(deps.storageUse));
  api.route("/", basemapRoutes(deps.basemaps));
  api.route("/", assetRoutes(deps.spriteSets, deps.fonts, deps.people));
  api.route("/", uploadRoutes(deps.uploads, deps.people));
  api.route("/", coordinateSystemRoutes(deps.coordinateSystems));
  api.route("/", jobRoutes(deps.jobs, deps.people));
  api.route("/", auditRoutes(deps.audit));
  api.route(
    "/",
    eventRoutes(deps.events, {
      personNow: personResolver(deps.resolveUser, deps.apiKeys),
      managedOf: deps.permissions?.managedOf,
      notices: deps.notices,
    }),
  );
  api.route("/", userRoutes(deps.users, deps.personData));
  api.route("/", teamRoutes(deps.teams));
  api.route("/", webhookRoutes(deps.webhooks));
  api.route(
    "/",
    settingsRoutes({
      settings: deps.settings,
      catalogue: deps.catalogue,
      storage: deps.catalogueStorage,
    }),
  );
  // Exchange a session for a short-lived tile token (D-044); open to any signed-in user.
  api.route("/", tileTokenRoutes(deps.tokens, deps.now, deps.permissions));

  return api;
}

/**
 * The public catalogue for the sign-in page's link (D-148): its title, or null
 * when it is off. The setting is cached (D-122); a failure to read it gives null
 * rather than failing the health check.
 */
async function publicCatalogue(
  settings: SettingsService | undefined,
): Promise<{ title: string | null } | null> {
  if (!settings) return null;
  try {
    const value = await settings.catalogue();
    return value.enabled ? { title: value.title } : null;
  } catch {
    return null;
  }
}
