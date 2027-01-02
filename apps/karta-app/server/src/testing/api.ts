/**
 * For integration tests: the whole `/api` over PostgreSQL, with the services
 * main.ts gives it, and in-memory storage and queue; and `/pub` for its
 * catalogue, search and attachments. The person is named by
 * their id in `x-test-user`, and read from the database for each request, as
 * the session resolver does: a role or a team changed in a test counts at once.
 */
import { randomUUID } from "node:crypto";
import { Hono } from "hono";
import { createFontService } from "../assets/fonts.js";
import { createSpriteSetService } from "../assets/sprites.js";
import { createAttachmentImportService, createImportEnder } from "../attachments/imports.js";
import { createPublicAttachments } from "../attachments/public.js";
import { createAttachmentService } from "../attachments/service.js";
import { createAuditService } from "../audit/service.js";
import type { Auth } from "../auth/auth.js";
import { sessionResolver } from "../auth/guard.js";
import { createBackgroundStatusService } from "../background/status.js";
import { createBasemapService } from "../basemaps/service.js";
import { loadCatalog } from "../catalog/cache.js";
import { createCatalogueService } from "../catalogue/service.js";
import { createSettingsService } from "../catalogue/settings.js";
import { createThumbnailService, thumbnailDropper } from "../catalogue/thumbnails.js";
import { findCoordinateSystems } from "../data/crs.js";
import { createDataService } from "../data/service.js";
import { createTotalsService } from "../data/totals.js";
import { createFeatureEditService } from "../data/write.js";
import type { Db } from "../db/client.js";
import { createExportService } from "../exports/service.js";
import { JobEventHub } from "../jobs/events.js";
import { createJobService } from "../jobs/service.js";
import { createApiKeyService } from "../keys/service.js";
import { DraftEvents } from "../maps/draft-events.js";
import { createMapDraftService } from "../maps/drafts.js";
import { createMapImageService } from "../maps/images.js";
import { createMapService } from "../maps/service.js";
import { createMapVersionService } from "../maps/versions.js";
import { parseAllowPrivate } from "../net/addresses.js";
import type { RateLimiter, RateLimits } from "../net/rate-limit.js";
import { createDownloader } from "../net/safe-fetch.js";
import { createPermissionService } from "../permissions/service.js";
import { createRecipeService } from "../recipes/service.js";
import { createFieldChangeService } from "../registry/field-changes.js";
import { createLayerRegistry } from "../registry/layers.js";
import { allStartingStyles } from "../registry/starting-styles.js";
import { createTableEditingService } from "../registry/table-editing.js";
import { createRemoteService } from "../remote/service.js";
import { apiRoutes } from "../routes/api.js";
import { pubRoutes } from "../routes/pub.js";
import { createSampleService } from "../sample/service.js";
import { createScheduleService } from "../schedules/service.js";
import { createSecretBox } from "../secrets.js";
import { createStatsService } from "../stats/service.js";
import { storageUse } from "../stats/storage.js";
import { createMapStyles } from "../styles/map-style.js";
import { createStyleService } from "../styles/service.js";
import { createTeamService } from "../teams/service.js";
import { createTileTokenService } from "../tiles/token.js";
import { createUploadService } from "../uploads/service.js";
import { createPersonDataService } from "../users/deletion.js";
import { createNamePeople } from "../users/names.js";
import { createUserService } from "../users/service.js";
import { createWebhookSender } from "../webhooks/sender.js";
import { createWebhookService } from "../webhooks/service.js";
import { noBundledGlyphs, unusedService } from "./catalog.js";
import { fakeQueue, fakeStorage } from "./fakes.js";
import type { TestDatabase } from "./pg.js";

export const TEST_APP_URL = "http://localhost:5173";

export interface TestApiOptions {
  rateLimits?: RateLimits;
  /** The clock of API keys and tile tokens; the database keeps its own. */
  now?: () => Date;
  /** How much each person may store (D-196). Read at each request, so a test can change it. */
  userStorageMaxBytes?: number | undefined;
  /** How much the whole installation may store (D-263); read at each request too. */
  storageMaxBytes?: number | undefined;
  /** How long a deletion with the data works in one request (D-197). */
  deletionBudgetMs?: number;
}

export function testApi(db: Db, options: TestApiOptions = {}) {
  const apiKeys = createApiKeyService(db, options.now);
  const queue = fakeQueue();
  const storage = fakeStorage();
  const events = new JobEventHub();
  const draftEvents = new DraftEvents();
  const jobs = createJobService(db, queue, {
    get userStorageMaxBytes() {
      return options.userStorageMaxBytes;
    },
    get storageMaxBytes() {
      return options.storageMaxBytes;
    },
  });
  const recipes = createRecipeService(db, {
    jobs,
    get userStorageMaxBytes() {
      return options.userStorageMaxBytes;
    },
    get storageMaxBytes() {
      return options.storageMaxBytes;
    },
  });
  const uploads = createUploadService(db, storage, jobs, {
    maxBytes: 1024 ** 3,
    get userStorageMaxBytes() {
      return options.userStorageMaxBytes;
    },
    get storageMaxBytes() {
      return options.storageMaxBytes;
    },
    log: () => {},
  });
  const pubBaseUrl = `${TEST_APP_URL}/pub`;
  const maps = createMapService(db, { dropThumbnail: thumbnailDropper(storage), pubBaseUrl });
  const mapImages = createMapImageService(db, storage, maps, {
    get userStorageMaxBytes() {
      return options.userStorageMaxBytes;
    },
    get storageMaxBytes() {
      return options.storageMaxBytes;
    },
  });
  const mapVersions = createMapVersionService(db, maps);
  const teams = createTeamService(db);
  const audit = createAuditService(db);
  const data = createDataService(db);
  const totals = createTotalsService(db);
  const permissions = createPermissionService(db, { dataSchema: "karta_data", audit });
  const edits = createFeatureEditService(db, { dataSchema: "karta_data", jobs, log: () => {} });
  const registry = createLayerRegistry(db, {
    dataSchema: "karta_data",
    jobs,
    audit,
    endImports: createImportEnder(jobs, uploads, () => {}),
    dropThumbnail: thumbnailDropper(storage),
  });
  const sample = createSampleService(db, {
    uploads,
    jobs,
    registry,
    maps,
    audit,
    log: () => {},
  });
  // Read fresh for each request: no NOTIFY needed.
  const catalog = { listening: true, current: () => loadCatalog(db) };
  const tokens = createTileTokenService({
    secret: "t".repeat(40),
    ttlSeconds: 300,
    apiKeys: async (hash) => (await catalog.current()).apiKeysByHash.get(hash),
  });
  const settings = createSettingsService(db, { ttlMs: 0 });
  const catalogue = createCatalogueService(db);
  const offline = async () => {
    throw new Error("no network in tests");
  };
  const session = {
    api: {
      getSession: async ({ headers }: { headers: Headers }) => {
        const id = headers.get("x-test-user");
        return id ? { user: { id } } : null;
      },
    },
  } as unknown as Auth;
  // Webhooks with a key of their own, and a receiver that takes everything (D-177).
  const webhookSecrets = createSecretBox({ key: Buffer.alloc(32, 7) });
  const webhookPoster = { check: async () => {}, post: async () => ({ status: 204 }) };
  const webhookSender = createWebhookSender(db, { poster: webhookPoster, secrets: webhookSecrets });
  const app = new Hono();
  app.route(
    "/api",
    apiRoutes({
      authHandler: async () => new Response(null),
      resolveUser: sessionResolver(session, db),
      publicAppUrl: TEST_APP_URL,
      registry,
      uploads,
      coordinateSystems: (q, limit) => findCoordinateSystems(db, q, limit),
      recipes,
      schedules: createScheduleService(db, {
        recipes,
        // Names resolve to a public address; literal ones are judged as they are.
        downloader: createDownloader(
          { timeoutMs: 1000, maxBytes: 1024 ** 3, allowPrivate: parseAllowPrivate("10.1.2.3") },
          { lookup: async () => [{ address: "8.8.8.8", family: 4 }] },
        ),
        secrets: createSecretBox({ key: Buffer.alloc(32, 7) }),
      }),
      fields: createFieldChangeService(db, { dataSchema: "karta_data", jobs }),
      tableEditing: createTableEditingService(db, { dataSchema: "karta_data" }),
      jobs,
      events,
      tokens,
      styles: createStyleService(db, { pubBaseUrl }),
      spriteSets: createSpriteSetService(db, storage, jobs, { pubBaseUrl }),
      fonts: createFontService(db, storage, jobs, { bundledFonts: () => ["Noto Sans Regular"] }),
      maps,
      mapDrafts: createMapDraftService(db, maps),
      mapVersions,
      sample,
      totals,
      draftEvents,
      mapStyles: createMapStyles({
        // No basemap can be fetched here: it is left out.
        basemapStyles: { get: async () => null } as never,
        ogcBaseUrl: `${TEST_APP_URL}/ogc`,
        pubBaseUrl,
        bundledFonts: noBundledGlyphs.fonts,
        attachments: true,
        featureSearch: true,
        placeSearch: false,
      }),
      basemaps: createBasemapService(db, {
        style: { fetchJson: offline },
        // Any tile is there.
        tile: {
          fetch: async () =>
            new Response("png", { headers: { "content-type": "image/png" } }) as never,
        },
      }),
      apiKeys,
      now: options.now,
      rateLimits: options.rateLimits,
      clientAddress: (c) => c.req.header("x-test-address") ?? "192.0.2.1",
      users: createUserService(db, {
        publicAppUrl: TEST_APP_URL,
        hashPassword: async () => "hash",
        audit,
        get userStorageMaxBytes() {
          return options.userStorageMaxBytes;
        },
        get storageMaxBytes() {
          return options.storageMaxBytes;
        },
      }),
      personData: createPersonDataService(db, {
        registry,
        maps,
        uploads,
        teams,
        jobs,
        audit: createAuditService(db),
        budgetMs: options.deletionBudgetMs,
      }),
      teams,
      permissions,
      catalog,
      data,
      edits,
      attachments: createAttachmentService(db, {
        dataSchema: "karta_data",
        edits,
        jobs,
        storage,
        maxBytes: 20 * 1024 ** 2,
        perFeature: 3,
        get userStorageMaxBytes() {
          return options.userStorageMaxBytes;
        },
        get storageMaxBytes() {
          return options.storageMaxBytes;
        },
        signedUrlTtlSeconds: 60,
        log: () => {},
      }),
      attachmentImports: createAttachmentImportService(db, {
        jobs,
        uploads,
        perFeature: 3,
        get userStorageMaxBytes() {
          return options.userStorageMaxBytes;
        },
        get storageMaxBytes() {
          return options.storageMaxBytes;
        },
        log: () => {},
      }),
      exports: createExportService({
        db,
        jobs,
        storage,
        data,
        catalog,
        permissions,
        settings: { ttlHours: 24, maxFeatures: 1000, signedUrlTtlSeconds: 60 },
      }),
      remote: createRemoteService(db, {
        fetcher: offline as never,
        secrets: createSecretBox({}),
        log: () => {},
      }),
      settings,
      catalogue,
      thumbnails: createThumbnailService(db, storage, maps),
      mapImages,
      catalogueStorage: storage,
      audit: createAuditService(db),
      webhooks: createWebhookService(db, {
        secrets: webhookSecrets,
        poster: webhookPoster,
        sender: webhookSender,
      }),
      stats: createStatsService(db),
      people: createNamePeople(db),
      background: createBackgroundStatusService(db),
      storageUse: { use: () => storageUse(db), limit: () => options.storageMaxBytes },
      log: () => {},
    }),
  );
  const unlimited = { hit: () => ({ ok: true }) } as unknown as RateLimiter;
  app.route(
    "/pub",
    pubRoutes({
      catalog,
      tokens,
      basemapStyles: unusedService(),
      ogcBaseUrl: `${TEST_APP_URL}/ogc`,
      pubBaseUrl,
      glyphs: noBundledGlyphs,
      storage,
      catalogue,
      settings,
      attachments: createPublicAttachments(db, { storage, signedUrlTtlSeconds: 60 }),
      totals: { service: totals, limit: unlimited, clientAddress: () => "192.0.2.1" },
      search: {
        data,
        limits: { features: unlimited, places: unlimited },
        clientAddress: () => "192.0.2.1",
      },
    }),
  );
  return {
    app,
    queue,
    storage,
    events,
    draftEvents,
    mapImages,
    mapVersions,
    sample,
    jobs,
    uploads,
    registry,
    recipes,
    audit,
    permissions,
    apiKeys,
    tokens,
  };
}

/** An upload table with two points and its layer, as `vector_ingest` makes them (D-049, D-127). */
export async function addUploadLayer(
  testDb: TestDatabase,
  upload: { id?: string | null } = {},
): Promise<{ id: string; table: string }> {
  const table = `t_${randomUUID().slice(0, 13).replace("-", "_")}`;
  await testDb.query(
    "karta_worker",
    `create table karta_data.${table}
       (karta_fid bigserial primary key, name text, region text, geom geometry(Point, 4326));
     insert into karta_data.${table} (name, region, geom) values
       ('A', 'West', 'SRID=4326;POINT(13.40 52.50)'), ('B', 'East', 'SRID=4326;POINT(13.41 52.51)');
     grant select, insert, update, delete on karta_data.${table} to karta_app;
     grant usage on sequence karta_data.${table}_karta_fid_seq to karta_app;`,
  );
  const { rows } = await testDb.query(
    "karta_worker",
    `select karta.register_layer('upload', 'karta_data', $1, 'geom', null, $1, $2::jsonb, $3) as id`,
    [table, JSON.stringify(allStartingStyles()), upload.id ?? null],
  );
  return { id: rows[0].id, table };
}

/** Gives a team permissions on a layer, straight in the database. */
export async function givePermission(
  testDb: TestDatabase,
  teamId: string,
  layerId: string,
  actions: ("read" | "export" | "write" | "manage")[],
  rowFilter: unknown = null,
): Promise<void> {
  for (const action of actions) {
    await testDb.query(
      "superuser",
      `insert into karta.permissions (team_id, layer_id, action, row_filter)
       values ($1, $2, $3::karta.permission_action, $4::jsonb)`,
      [teamId, layerId, action, action === "read" && rowFilter ? JSON.stringify(rowFilter) : null],
    );
  }
}
