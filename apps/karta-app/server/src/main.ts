import { createHmac } from "node:crypto";
import type { Server } from "node:http";
import { serve } from "@hono/node-server";
import { createApp } from "./app.js";
import { createFontService } from "./assets/fonts.js";
import { loadBundledGlyphs } from "./assets/glyphs.js";
import { createSpriteSetService } from "./assets/sprites.js";
import { createAttachmentImportService, createImportEnder } from "./attachments/imports.js";
import { createPublicAttachments } from "./attachments/public.js";
import { createAttachmentService } from "./attachments/service.js";
import { createAuditService } from "./audit/service.js";
import { createAuth } from "./auth/auth.js";
import { ensureFirstAdmin } from "./auth/bootstrap.js";
import { sessionResolver } from "./auth/guard.js";
import { startHatchetWorker } from "./background/hatchet.js";
import { type Background, MAX_RUNS, startBackground, uploadCleanup } from "./background/service.js";
import { createBackgroundStatusService, recordRound, recordStart } from "./background/status.js";
import { createBasemapService } from "./basemaps/service.js";
import { CatalogCache, loadCatalog } from "./catalog/cache.js";
import { createCatalogueService } from "./catalogue/service.js";
import { createSettingsService } from "./catalogue/settings.js";
import { createThumbnailService, thumbnailDropper } from "./catalogue/thumbnails.js";
import { loadConfig, redactSmtpUrl } from "./config.js";
import { validateExtraCrs } from "./data/crs.js";
import { createDataService } from "./data/service.js";
import { createTotalsService } from "./data/totals.js";
import { createFeatureEditService } from "./data/write.js";
import { createDb } from "./db/client.js";
import { createPublicDb, publicShare } from "./db/public.js";
import { setupDatabase } from "./db/setup.js";
import { missingFrom, waitForDatabase, waitForSchema } from "./db/wait.js";
import { createExportService } from "./exports/service.js";
import { createGeocoder } from "./geocode/geocoder.js";
import { JobEventHub } from "./jobs/events.js";
import { noJobQueue } from "./jobs/queue.js";
import { createJobService } from "./jobs/service.js";
import { createWorkhorseQueue } from "./jobs/workhorse.js";
import { createApiKeyService } from "./keys/service.js";
import { createKeyUsage } from "./keys/usage.js";
import { createMailer } from "./mail/mailer.js";
import { advisoryLock, CLEANUP_LOCK_KEY, startMaintenance } from "./maintenance.js";
import { DRAFTS_CHANNEL, DraftEvents } from "./maps/draft-events.js";
import { createMapDraftService } from "./maps/drafts.js";
import { createMapImageService } from "./maps/images.js";
import { createMapService } from "./maps/service.js";
import { createMapVersionService } from "./maps/versions.js";
import { createMetrics } from "./metrics/metrics.js";
import { createPublicQueueMetrics } from "./metrics/public-queue.js";
import { clientAddress } from "./net/client-address.js";
import { createRateLimits, fixedWindowLimiter } from "./net/rate-limit.js";
import { createDownloader, createProxyFetcher, createSafeFetcher } from "./net/safe-fetch.js";
import { createSafePoster } from "./net/safe-post.js";
import { NOTICES_CHANNEL, NoticeEvents } from "./notices/events.js";
import { createPermissionService } from "./permissions/service.js";
import { errorForLog, reason, reasons } from "./reason.js";
import { createRecipeService } from "./recipes/service.js";
import { createFieldChangeService } from "./registry/field-changes.js";
import { createLayerRegistry } from "./registry/layers.js";
import { createTableEditingService } from "./registry/table-editing.js";
import { createRemoteProxy } from "./remote/proxy.js";
import { createRemoteService } from "./remote/service.js";
import { createSampleService } from "./sample/service.js";
import { createScheduleRunner } from "./schedules/runner.js";
import { createScheduleService } from "./schedules/service.js";
import { createSecretBox } from "./secrets.js";
import { shutDown } from "./shutdown.js";
import { createStatsService } from "./stats/service.js";
import { storageUse } from "./stats/storage.js";
import { watchStorage } from "./storage/health.js";
import { createStorage } from "./storage/storage.js";
import { createBasemapStyleCache } from "./styles/basemap-cache.js";
import { createMapStyles } from "./styles/map-style.js";
import { createStyleService } from "./styles/service.js";
import { createTeamService } from "./teams/service.js";
import { createTileService } from "./tiles/cached.js";
import { createLiveTileEngine } from "./tiles/live.js";
import { createPmtilesReader, rasterTiles } from "./tiles/pmtiles.js";
import { createTileTokenService } from "./tiles/token.js";
import { createUploadService } from "./uploads/service.js";
import { createPersonDataService } from "./users/deletion.js";
import { createNamePeople } from "./users/names.js";
import { createUserService } from "./users/service.js";
import { createWebhookSender, SEND_TIMEOUT_MS, WEBHOOKS_CHANNEL } from "./webhooks/sender.js";
import { createWebhookService } from "./webhooks/service.js";

/** How long a queued or running job may stay unchanged before its run is checked (D-155). */
const LOST_JOB_AFTER_MS = 15 * 60_000;

const log = (message: string) => console.log(`[karta-app] ${message}`);

async function main(): Promise<void> {
  const config = loadConfig();
  const role = config.serverRole;

  // Any Compose combination may start karta-app before its database (D-144).
  await waitForDatabase(config.migrateOnStart ? config.migrationDatabaseUrl : config.databaseUrl, {
    log,
  });

  if (config.migrateOnStart) {
    await setupDatabase({
      migrationDatabaseUrl: config.migrationDatabaseUrl,
      dataSchema: config.dataSchema,
      tasks: config.tasks,
      basemapSeedFile: config.basemapSeedFile,
      log,
    });
    // Asked as the role that serves: its rights may be missing where its name is another.
    const lack = await missingFrom(config.databaseUrl);
    if (lack !== undefined) throw new Error(`The database is not ready after migrating: ${lack}.`);
  } else {
    // Another replica migrates, and may start later than this one (D-185).
    await waitForSchema(config.databaseUrl, { log });
  }

  // What anyone may ask for has a part of the connections to itself (D-223).
  const forPublic = role.tiles ? publicShare(config.databasePoolMax) : 0;
  const publicQueueMetrics =
    config.metricsToken && forPublic > 0 ? createPublicQueueMetrics() : undefined;
  const db = createDb(
    config.databaseUrl,
    config.statementTimeout,
    config.databasePoolMax - forPublic,
  );
  const publicDb =
    forPublic > 0
      ? createPublicDb(config.databaseUrl, {
          max: forPublic,
          timeoutMs: config.publicQueryTimeoutMs,
          statementTimeout: config.statementTimeout,
          queueObserver: publicQueueMetrics,
          cancelOver: db.$client,
        })
      : db;
  await db.$client.query("select 1"); // Fail fast if the runtime role cannot connect.
  // An unknown EPSG code in KARTA_FEATURES_EXTRA_CRS stops the start (D-088).
  await validateExtraCrs(db, config.featuresExtraCrs);

  // The audit log (D-145): changes through /api, and sign-ins.
  const audit = createAuditService(db);
  const auth = createAuth({
    db,
    secret: config.authSecret,
    publicAppUrl: config.publicAppUrl,
    sso: config.sso,
    onSignIn: (userId, path) => audit.recordSignIn(userId, path),
    onPasswordChange: (userId, path) => audit.recordPassword(userId, "change_password", path),
    onSignOnChange: (userId, { action, ...details }) =>
      audit.recordSignOnChange(userId, action, details),
  });
  if (role.api) {
    const firstAdmin = await ensureFirstAdmin(auth, db, config.firstAdmin);
    if (firstAdmin === "created") log(`Created the first admin, ${config.firstAdmin?.email}.`);
    if (firstAdmin === "not-configured") {
      log(
        "No users yet: set KARTA_ADMIN_EMAIL and KARTA_ADMIN_PASSWORD to create the first admin.",
      );
    }
  }

  // The catalog cache serves the tile path, so only replicas with /ogc and /pub keep one.
  const catalog = new CatalogCache({
    load: (own) => loadCatalog(own ?? db, undefined, config.dataSchema),
    listenUrl: role.tiles ? config.listenDatabaseUrl : undefined,
    ttlMs: config.catalogTtlMs,
    log,
  });
  if (role.tiles) await catalog.start();

  // Job changes: for the panel's event stream (D-145), and for the background work,
  // which goes on when a schedule's job has ended.
  // The same connection hears of changes to map drafts, for their previews (D-207), and
  // of webhook messages to send (D-274), on the replicas that send them, and of news for
  // the bell that no job tells (D-278).
  const stopping = new AbortController();
  const draftEvents = new DraftEvents(stopping.signal);
  const backgroundStatus = createBackgroundStatusService(db);
  const notices = new NoticeEvents({ background: backgroundStatus });
  let wakeWebhooks = () => {};
  const jobEvents = new JobEventHub({
    listenUrl: role.api || role.background ? config.listenDatabaseUrl : undefined,
    also: {
      [DRAFTS_CHANNEL]: (payload) => draftEvents.receive(payload),
      [WEBHOOKS_CHANNEL]: () => wakeWebhooks(),
      [NOTICES_CHANNEL]: (payload) => notices.receive(payload),
    },
    onReconnect: () => {
      draftEvents.missed();
      wakeWebhooks();
    },
    log,
  });
  await jobEvents.start();

  // API keys on the tile path resolve from the catalog cache, never the database (D-044).
  const keyUsage = createKeyUsage(db, { log });
  const tokens = createTileTokenService({
    ...config.tileTokens,
    apiKeys: async (hash) => (await catalog.current()).apiKeysByHash.get(hash),
    onKeyUsed: keyUsage.used,
  });

  // Jobs start from /api and from schedules; the tiles role starts none (D-061).
  const queue = role.api || role.background ? createWorkhorseQueue(db, config.tasks) : noJobQueue;
  const jobs = createJobService(db, queue, {
    log,
    maxUnfinishedLoads: config.userUnfinishedLoads,
    userStorageMaxBytes: config.userStorageMaxBytes,
    storageMaxBytes: config.storageMaxBytes,
  });
  const storage = createStorage(config.storage, config.publicStorageUrl, {
    requestTimeoutMs: 30_000,
  });
  const storageWatch = watchStorage(storage, log);
  // How much each person may store (D-196), and the whole installation (D-263).
  const { userStorageMaxBytes, storageMaxBytes } = config;
  const uploads = createUploadService(db, storage, jobs, {
    maxBytes: config.uploadMaxBytes,
    unusedUploadDays: config.unusedUploadDays,
    replacedGraceSeconds: config.buildGraceSeconds,
    userStorageMaxBytes,
    storageMaxBytes,
    log,
  });
  // Bundled fonts (D-064): read once; a missing dir only means no bundled fonts.
  const glyphs = loadBundledGlyphs(config.glyphsDir, log);
  const pubBaseUrl = `${config.publicAppUrl}/pub`;
  // One read-only data service behind OGC API Features and the item API (D-087).
  const data = createDataService(db, { sortMaxRows: config.sortMaxRows });
  // As `data`, for visitors.
  const publicData = createDataService(publicDb);
  // A third of the connections at most, so that tiles always find one (D-212).
  const totals = createTotalsService(publicDb, {
    timeoutMs: config.totalsTimeoutSeconds * 1000,
    atOnce: Math.max(1, Math.floor(config.databasePoolMax / 3)),
  });
  // Outbound requests to URLs an admin typed go through the guard (rule 13).
  const outbound = (accept: string, maxBytes: number) =>
    createSafeFetcher({
      timeoutMs: 5_000,
      maxBytes,
      maxRedirects: 3,
      allowPrivate: config.outboundAllowPrivate,
      accept,
    });

  // Remote layers (D-092 to D-094): proxy secrets, and the proxy's own fetcher,
  // pooled per upstream origin, limited per host, with the operator's allowlist.
  const secrets = createSecretBox(config.secrets);
  const proxyFetcher = createProxyFetcher(config.proxy);
  // Webhooks (D-177): admins set them, so the operator's allowlist applies.
  const webhookPoster = createSafePoster({
    timeoutMs: SEND_TIMEOUT_MS,
    allowPrivate: config.proxy.allowPrivate,
  });
  const webhookSender = createWebhookSender(db, {
    poster: webhookPoster,
    secrets,
    audit,
    listening: () => jobEvents.listening,
    log,
  });
  // One PMTiles cache for published builds and proxied remote files (D-079).
  const pmtiles = createPmtilesReader(storage, { cacheBytes: config.pmtilesCacheBytes });
  // Uploaded rasters' display tiles, from the same reader and cache (D-102).
  const rasters = rasterTiles(pmtiles);
  const permissions = createPermissionService(db, { dataSchema: config.dataSchema, audit });
  // The public catalogue (D-122 to D-124): one setting, read by /api, /pub and the viewer pages.
  const settings = createSettingsService(db);
  const catalogue = createCatalogueService(db);
  const publicCatalogue = createCatalogueService(publicDb);
  const maps = createMapService(db, { dropThumbnail: thumbnailDropper(storage), pubBaseUrl });
  const mapDrafts = createMapDraftService(db, maps);
  const mapVersions = createMapVersionService(db, maps);
  const mapImages = createMapImageService(db, storage, maps, {
    userStorageMaxBytes,
    storageMaxBytes,
  });
  const teams = createTeamService(db);
  // Remote basemap styles, fetched through the outbound guard (rule 13).
  const basemapStyles = createBasemapStyleCache(outbound("application/json", 5 * 1024 * 1024), {
    ttlMs: 10 * 60_000,
    staleTtlMs: 24 * 60 * 60_000,
    log,
  });
  // Email (D-120): off unless both mail settings are set. The URL is logged without its password.
  const mailer = createMailer(config.mail);
  if (role.api) {
    log(
      config.mail
        ? `Email is on, through ${redactSmtpUrl(config.mail.smtpUrl)}.`
        : "Email is off: admins copy invite and reset links themselves.",
    );
  }

  // Schedules (D-176): their files come through the guard too, with limits of their own.
  const downloader = createDownloader({
    timeoutMs: config.scheduleTimeoutMs,
    maxBytes: config.uploadMaxBytes,
    allowPrivate: config.proxy.allowPrivate,
  });
  const registry = createLayerRegistry(db, {
    dataSchema: config.dataSchema,
    jobs,
    audit,
    endImports: createImportEnder(jobs, uploads, log),
    dropThumbnail: thumbnailDropper(storage),
  });
  // Feature editing (D-125 to D-128): upload layers only, through the item API.
  const edits = createFeatureEditService(db, { dataSchema: config.dataSchema, jobs, log });
  const scheduleRunner = createScheduleRunner({
    db,
    queue,
    // Whoever may look at the queue sees it (D-185).
    hostKey: (host) =>
      createHmac("sha256", config.authSecret).update(`schedule host ${host}`).digest("hex"),
    downloader,
    uploads,
    registry,
    jobs,
    secrets,
    audit,
    userStorageMaxBytes,
    storageMaxBytes,
    log,
  });
  const recipes = createRecipeService(db, {
    jobs,
    userStorageMaxBytes,
    storageMaxBytes,
    wake: () => background?.wake(),
  });
  // "Try it with sample data" (D-219).
  const sample = createSampleService(db, { uploads, jobs, registry, maps, audit, log });
  let background: Background | undefined;
  // For the operator's Prometheus (D-183): nothing is counted without a token.
  const metrics = config.metricsToken
    ? createMetrics({
        token: config.metricsToken,
        role,
        db,
        publicDb: publicDb === db ? undefined : publicDb,
        publicQueueMetrics,
        catalog,
        storageMaxBytes,
        log,
      })
    : undefined;

  const app = createApp({
    serverRole: role,
    webDist: config.webDist,
    metrics,
    clientAddress: clientAddress(config.trustProxy),
    storageHealth: storageWatch.current,
    api: {
      authHandler: auth.handler,
      resolveUser: sessionResolver(auth, db),
      publicAppUrl: config.publicAppUrl,
      registry,
      recipes,
      schedules: createScheduleService(db, {
        downloader,
        secrets,
        recipes,
        wake: () => background?.wake(),
      }),
      background: backgroundStatus,
      fields: createFieldChangeService(db, { dataSchema: config.dataSchema, jobs }),
      tableEditing: createTableEditingService(db, { dataSchema: config.dataSchema }),
      uploads,
      jobs,
      events: jobEvents,
      notices,
      tokens,
      styles: createStyleService(db, { pubBaseUrl, dataSchema: config.dataSchema }),
      spriteSets: createSpriteSetService(db, storage, jobs, { pubBaseUrl }),
      fonts: createFontService(db, storage, jobs, { bundledFonts: () => glyphs.fonts }),
      maps,
      mapDrafts,
      mapVersions,
      sample,
      totals,
      draftEvents,
      // As /pub builds them for visitors.
      mapStyles: createMapStyles({
        basemapStyles,
        ogcBaseUrl: `${config.publicAppUrl}/ogc`,
        pubBaseUrl,
        bundledFonts: glyphs.fonts,
        attachments: true,
        featureSearch: true,
        placeSearch: config.geocoderUrl !== undefined,
        personalMapNote: config.personalMapNote,
      }),
      apiKeys: createApiKeyService(db, undefined, keyUsage.used),
      users: createUserService(db, {
        publicAppUrl: config.publicAppUrl,
        // better-auth's hasher, as for the first admin (D-082).
        hashPassword: async (password) => (await auth.$context).password.hash(password),
        mailer,
        userStorageMaxBytes,
        storageMaxBytes,
        unusedUploadDays: config.unusedUploadDays,
        audit,
      }),
      // Deleting a person with their data (D-197), through the services above.
      personData: createPersonDataService(db, { registry, maps, uploads, teams, jobs, audit, log }),
      email: mailer !== null,
      sso: config.sso
        ? {
            type: config.sso.type,
            name: config.sso.name,
            createsAccounts: config.sso.createUsers,
          }
        : undefined,
      // In memory, per replica (D-121); the client address follows KARTA_TRUST_PROXY.
      rateLimits: createRateLimits(),
      clientAddress: clientAddress(config.trustProxy),
      log,
      settings,
      catalogue,
      thumbnails: createThumbnailService(db, storage, maps),
      mapImages,
      catalogueStorage: storage,
      audit,
      webhooks: createWebhookService(db, { secrets, poster: webhookPoster, sender: webhookSender }),
      teams,
      stats: createStatsService(db),
      storageUse: { use: () => storageUse(db), limit: () => storageMaxBytes },
      people: createNamePeople(db),
      permissions,
      // Exports (D-097 to D-101): rights from the database, files through signed URLs.
      exports: createExportService({
        db,
        jobs,
        storage,
        data,
        catalog,
        permissions,
        settings: {
          ...config.exports,
          signedUrlTtlSeconds: config.signedUrlTtlSeconds,
          extraCrs: config.featuresExtraCrs,
        },
      }),
      // Remote layers (D-091): probes go through the guard's probe mode (D-094).
      remote: createRemoteService(db, { fetcher: proxyFetcher.probe, secrets, log }),
      data,
      edits,
      // Photos and PDFs on features (D-186, D-187): files go straight to storage.
      attachments: createAttachmentService(db, {
        dataSchema: config.dataSchema,
        edits,
        jobs,
        storage,
        ...config.attachments,
        userStorageMaxBytes,
        storageMaxBytes,
        signedUrlTtlSeconds: config.signedUrlTtlSeconds,
        log,
      }),
      attachmentImports: createAttachmentImportService(db, {
        jobs,
        uploads,
        perFeature: config.attachments.perFeature,
        dataSchema: config.dataSchema,
        userStorageMaxBytes,
        storageMaxBytes,
        log,
      }),
      // On an api-only replica the catalog is not kept warm: it loads when asked, within its TTL.
      catalog,
      // Replicas without /pub and /ogc keep no catalog (see above).
      onChange: role.tiles ? () => catalog.invalidate() : undefined,
      // The check fetches a style or tile 0/0/0 before a basemap is saved (D-070).
      basemaps: createBasemapService(
        db,
        {
          style: outbound("application/json", 5 * 1024 * 1024),
          tile: outbound("image/*", 5 * 1024 * 1024),
        },
        { dropThumbnail: thumbnailDropper(storage) },
      ),
    },
    pub: {
      catalog,
      tokens,
      countTile: metrics?.countTile,
      basemapStyles,
      ogcBaseUrl: `${config.publicAppUrl}/ogc`,
      pubBaseUrl,
      glyphs,
      personalMapNote: config.personalMapNote,
      storage,
      signedUrlTtlSeconds: config.signedUrlTtlSeconds,
      remoteProxy: createRemoteProxy({
        fetcher: proxyFetcher,
        secrets,
        pmtiles: pmtiles.archives,
        maxBytes: config.proxy.maxBytes,
        log,
      }),
      rasterTiles: rasters,
      attachments: createPublicAttachments(publicDb, {
        storage,
        signedUrlTtlSeconds: config.signedUrlTtlSeconds,
      }),
      catalogue: publicCatalogue,
      settings,
      totals: {
        service: totals,
        limit: fixedWindowLimiter({ limit: 1200, windowMs: 60_000 }),
        clientAddress: clientAddress(config.trustProxy),
      },
      // The viewer's search (D-134, D-135), limited per client address.
      search: {
        data: publicData,
        geocoder: config.geocoderUrl
          ? createGeocoder({
              template: config.geocoderUrl,
              fetcher: outbound("application/geo+json, application/json", 1024 * 1024),
            })
          : undefined,
        limits: {
          features: fixedWindowLimiter({ limit: 60, windowMs: 60_000 }),
          places: fixedWindowLimiter({ limit: 30, windowMs: 60_000 }),
        },
        clientAddress: clientAddress(config.trustProxy),
      },
    },
    ogc: {
      catalog,
      listAll: async () => (await settings.catalogue()).listAll,
      // Live, from the tile cache or from the published build, by each layer's mode (D-074, D-079).
      tiles: createTileService(publicDb, createLiveTileEngine(publicDb), {
        log,
        pmtiles,
      }),
      rasterTiles: rasters,
      tokens,
      countTile: metrics?.countTile,
      baseUrl: `${config.publicAppUrl}/ogc`,
      pubBaseUrl,
      bundledFonts: glyphs.fonts,
      features: {
        data: publicData,
        maxLimit: config.featuresMaxLimit,
        extraCrs: config.featuresExtraCrs,
      },
    },
    pages: { catalogue: publicCatalogue, settings, publicAppUrl: config.publicAppUrl },
  });
  const server = serve({ fetch: app.fetch, port: config.port, hostname: config.host }, (info) => {
    log(`Serving role "${role.name}" on http://${info.address}:${info.port}`);
  });

  // Lost jobs and lost runs of schedules (D-155, D-185), by one replica at a time.
  const maintenance =
    role.api || role.background
      ? startMaintenance({
          // The lock belongs to a session, so it needs the direct connection, as LISTEN does.
          lock: advisoryLock(config.listenDatabaseUrl),
          tasks: {
            "lost jobs": (signal) => jobs.failLost({ olderThanMs: LOST_JOB_AFTER_MS, signal }),
            "lost runs": (signal) => scheduleRunner.failLost({ signal }),
          },
          log,
        })
      : undefined;

  // The background work (D-185, D-191). Its replicas share it: Hatchet deals out the
  // downloads, the schedules that are due and the webhooks' messages are claimed one
  // by one, and one replica at a time cleans up.
  const { hatchet } = config;
  if (role.background) {
    await recordStart(db).catch((e: unknown) =>
      log(`Background: could not record the start: ${reason(e)}`),
    );
  }
  if (role.background && hatchet) {
    background = startBackground(
      {
        runner: scheduleRunner,
        finishSamples: () => sample.finish(),
        recordWorking: (found) => recordRound(db, found),
        downloadTimeoutMs: config.scheduleTimeoutMs,
        log,
      },
      (tasks, onConnected) =>
        startHatchetWorker(hatchet, { tasks, slots: MAX_RUNS, onConnected, log }),
    );
  }
  // Apart from the checks above: it may take long, and has its own lock.
  const cleanup = role.background
    ? startMaintenance({
        lock: advisoryLock(config.listenDatabaseUrl, CLEANUP_LOCK_KEY),
        tasks: {
          ...uploadCleanup(uploads),
          "old job records": () => jobs.deleteOld(),
          "old map drafts": () => mapDrafts.deleteOld(),
          "old map versions": () => mapVersions.deleteOld(),
          // After them: a draft or a version may be what still names one.
          "unused map pictures": () => mapImages.deleteUnused(),
        },
        log,
      })
    : undefined;
  if (role.background) {
    wakeWebhooks = webhookSender.poke;
    webhookSender.start();
    // What waits for a job that has ended needn't wait for the next round: a schedule's
    // run, whose job nobody started, and perhaps sample data, which is loaded from a file.
    jobEvents.subscribe((job) => {
      if (job.finishedAt === null) return;
      const ofSchedule = job.createdBy === null && job.layerId !== null;
      if (ofSchedule || (job.type === "vector_ingest" && job.uploadId !== null)) {
        background?.wake();
      }
    });
  }

  const shutdown = () => {
    log("Shutting down.");
    proxyFetcher.close();
    void shutDown({
      server: server as Server,
      stops: {
        // Ends the event streams, which would keep the server open.
        "job events": () => {
          stopping.abort();
          return jobEvents.stop();
        },
        "storage check": async () => storageWatch.stop(),
        catalog: () => catalog.stop(),
        maintenance: () => maintenance?.stop(),
        "clean-up": () => cleanup?.stop(),
        "background work": () => background?.stop(),
        webhooks: () => webhookSender.stop(),
        "API keys": () => keyUsage.stop(),
      },
      end: () => Promise.all([...new Set([db, publicDb])].map((d) => d.$client.end())),
      exit: () => process.exit(0),
      log,
    });
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
}

// As Node does, but without the values of a query (D-223).
process.on("uncaughtException", (error) => {
  console.error(`[karta-app] ${errorForLog(error)}`);
  process.exit(1);
});

main().catch((error: unknown) => {
  console.error(`[karta-app] ${reasons(error).join("\n  caused by: ")}`);
  process.exit(1);
});
