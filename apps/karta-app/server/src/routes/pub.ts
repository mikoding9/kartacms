import { createHash } from "node:crypto";
import { LayerInteractionSchema, MapDesignSchema } from "@karta/job-types/map-design";
import { picturesOf, uploadedFonts } from "@karta/job-types/map-page";
import { type Context, Hono } from "hono";
import { cors } from "hono/cors";
import { z } from "zod";
import { openFont } from "../assets/fonts.js";
import { type BundledGlyphs, isGlyphRange, parseFontStack } from "../assets/glyphs.js";
import { attachmentsVary } from "../attachments/access.js";
import type { PublicAttachments } from "../attachments/public.js";
import { APP_NAME } from "../brand.js";
import type { CatalogSnapshot } from "../catalog/cache.js";
import type { CatalogueService } from "../catalogue/service.js";
import type { SettingsService } from "../catalogue/settings.js";
import { type BlockDataRequest, blockData } from "../data/block-data.js";
import { BlockDataBody, blockDataQuery } from "../data/block-data-docs.js";
import { SEARCH_QUERY, searchMap, searchQuery } from "../data/search.js";
import type { DataService } from "../data/service.js";
import type { TotalsService } from "../data/totals.js";
import { ApiError, apiErrorResponse, errorJson } from "../errors.js";
import { type Geocoder, GeocoderError, preferredLanguage } from "../geocode/geocoder.js";
import { openMapImage } from "../maps/images.js";
import type { CountTile } from "../metrics/requests.js";
import { type ClientAddress, connectionAddress } from "../net/client-address.js";
import { overloadErrors, serverBusy } from "../net/overload.js";
import { type RateLimiter, rateLimited } from "../net/rate-limit.js";
import { metadataView, rasterTileJson } from "../ogc/tileset.js";
import { groupDocument, PUB_GROUP } from "../openapi/groups.js";
import { named, Uuid } from "../openapi/schemas.js";
import type { ErrorDoc, RouteDoc } from "../openapi/types.js";
import { FieldViewSchema } from "../registry/fields.js";
import { startingStyleFor } from "../registry/starting-styles.js";
import type { RemoteProxy } from "../remote/proxy.js";
import { parseTile } from "../remote/upstream.js";
import type { StorageHealth } from "../storage/health.js";
import type { Storage } from "../storage/types.js";
import { assembleStyle } from "../styles/assemble.js";
import { styleAssets } from "../styles/assets.js";
import { LegendSettingsSchema } from "../styles/legend.js";
import { basemapOf, createMapStyles, layerEntry } from "../styles/map-style.js";
import { proxyTilesUrl } from "../styles/remote.js";
import type { Basemap, BasemapStyleCache, StyledLayer } from "../styles/types.js";
import {
  BUILD_PARAM,
  canReadLayer,
  canReadMap,
  isPublicMapRead,
  isPublicRead,
  layerAccess,
  mapFromQuery,
  mapHasLayer,
  tileCacheControl,
} from "../tiles/access.js";
import type { RasterTileReader } from "../tiles/pmtiles.js";
import { credentialQuery } from "../tiles/query.js";
import { rasterServe, rasterTileAnswer } from "../tiles/raster.js";
import type {
  TileAuthError,
  TileAuthResult,
  TileCaller,
  TileTokenService,
} from "../tiles/types.js";
import { PublicAttachmentSchema } from "./attachments.js";
import { catalogueRoutes } from "./catalogue.js";
import { MapGroupSchema } from "./maps.js";
import { fontAnswer, imageAnswer, imageResponse } from "./thumbnails.js";

export interface PubDeps {
  /** What the storage key may do (D-221), for health. app.ts passes it. */
  storageHealth?: (() => StorageHealth) | undefined;
  catalog: { listening: boolean; current(): Promise<CatalogSnapshot> };
  tokens: TileTokenService;
  /** Counts the tiles answered (D-183); absent: not counted. */
  countTile?: CountTile | undefined;
  basemapStyles: BasemapStyleCache;
  /** Public URL of /ogc, where the tiles are. */
  ogcBaseUrl: string;
  /** Public URL of /pub, for sprite and glyph URLs in styles. */
  pubBaseUrl: string;
  /** The bundled fonts' glyphs, on disk (D-064). */
  glyphs: BundledGlyphs;
  /**
   * Sprite sheets and uploaded glyphs are streamed from storage (D-065);
   * published files are reached through a signed URL (D-080).
   */
  storage: Pick<Storage, "get" | "presignGet">;
  /** Lifetime of a published file's signed URL; 300 s by default (D-080). */
  signedUrlTtlSeconds?: number | undefined;
  /** The remote-layer proxy (D-092); without it, proxied tiles are 404. */
  remoteProxy?: RemoteProxy | undefined;
  /** Data rasters' tiles, from the build's display tiles (D-105); without it, they are 404. */
  rasterTiles?: RasterTileReader | undefined;
  /**
   * The public catalogue and thumbnails (D-122, D-123), read from the database;
   * without them, the catalogue is off and no thumbnail is served.
   */
  catalogue?: Pick<CatalogueService, "search" | "featured" | "layer" | "thumbnailType"> | undefined;
  /** Photos and PDFs on features (D-186); without it, no layer has any. */
  attachments?: PublicAttachments | undefined;
  /** Said on public maps whose owner has a personal team (D-208). */
  personalMapNote?: string | undefined;
  /** Numbers and charts on a map's page (D-211), with their own limit per address. */
  totals?:
    | { service: TotalsService; limit: RateLimiter; clientAddress?: ClientAddress }
    | undefined;
  /** The catalogue setting (D-122). */
  settings?: Pick<SettingsService, "catalogue"> | undefined;
  /**
   * The viewer's search (D-134, D-135): the data service for features, the
   * operator's geocoder for places, and their per-address limits. Without
   * `data`, no feature search; without `geocoder`, no place search.
   */
  search?:
    | {
        data?: Pick<DataService, "items"> | undefined;
        geocoder?: Geocoder | undefined;
        limits: { features: RateLimiter; places: RateLimiter };
        clientAddress?: ClientAddress | undefined;
      }
    | undefined;
}

/** The files of one sprite build (D-063). */
const SPRITE_FILES: Record<string, string> = {
  "sprite.json": "application/json",
  "sprite.png": "image/png",
  "sprite@2x.json": "application/json",
  "sprite@2x.png": "image/png",
};

const IMMUTABLE = "public, max-age=31536000, immutable";
/** Glyphs are cached for a day (D-065). */
const GLYPH_CACHE = "public, max-age=86400";

/** `<prefix>/<file>`, whether or not the stored prefix ends with a slash. */
function under(prefix: string, file: string): string {
  return `${prefix.replace(/\/+$/, "")}/${file}`;
}

/** Why a tile credential was refused, for people. */
const AUTH_MESSAGES: Record<TileAuthError, string> = {
  invalid_token: "The token is not valid; send none for public data.",
  expired_token: "The tile token has expired; get a new one.",
  invalid_api_key: "The API key is unknown, revoked or expired.",
};

/** Unknown and unreadable look the same (D-085, D-111). */
const layerNotFound = (slug: string) =>
  errorJson("layer_not_found", `No layer with slug ${slug}, or the caller cannot read it.`);
const tileNotFound = () => errorJson("tile_not_found", "The layer has no such tile here.");

const basemapNotFound = (id: string) => errorJson("basemap_not_found", `No basemap with id ${id}.`);

/** RFC 9110 §13.1.2: If-None-Match uses the weak comparison. */
function matches(header: string | undefined, etag: string): boolean {
  if (!header) return false;
  const strip = (t: string) => t.trim().replace(/^W\//, "");
  return header.split(",").some((t) => t.trim() === "*" || strip(t) === strip(etag));
}

/**
 * `/pub`: kartaCMS's own public delivery endpoints (D-053): assembled map
 * styles, sprites, glyphs, the signed-URL redirect and the remote-layer proxy.
 * Like /ogc, it answers from the catalog cache and verifies tokens without a
 * database lookup (D-044). Sprites and glyphs are public (D-065).
 */
export function pubRoutes(deps: PubDeps): Hono {
  const pub = new Hono();
  const pubBaseUrl = deps.pubBaseUrl.replace(/\/+$/, "");
  // Read by map clients on other origins; credentials are bearer tokens, never cookies.
  pub.use(
    "*",
    cors({
      origin: "*",
      // Range: PMTiles clients send it to the build redirect, then to storage.
      allowHeaders: ["Authorization", "If-None-Match", "Range"],
      exposeHeaders: ["WWW-Authenticate", "ETag", "Retry-After"],
    }),
  );

  const mapStyles = createMapStyles({
    basemapStyles: deps.basemapStyles,
    ogcBaseUrl: deps.ogcBaseUrl,
    pubBaseUrl,
    bundledFonts: deps.glyphs.fonts,
    attachments: deps.attachments !== undefined,
    featureSearch: deps.search?.data !== undefined,
    placeSearch: deps.search?.geocoder !== undefined,
    personalMapNote: deps.personalMapNote,
  });

  /** The caller, or a 401 response for a bad token or key. */
  async function caller(c: Context): Promise<TileCaller | Response> {
    const auth: TileAuthResult = await deps.tokens.authenticate(c.req.raw);
    if (auth.ok) return auth.caller;
    c.header("WWW-Authenticate", `Bearer error="invalid_token"`);
    return c.json(errorJson(auth.error, AUTH_MESSAGES[auth.error]), 401);
  }

  /** The style document with a strong ETag, or 304 when the client has it. */
  function styleResponse(c: Context, style: unknown): Response {
    const body = JSON.stringify(style);
    const etag = `"${createHash("sha256").update(body).digest("base64url")}"`;
    c.header("ETag", etag);
    if (matches(c.req.header("If-None-Match"), etag)) return c.body(null, 304);
    return c.body(body, 200, { "Content-Type": "application/json" });
  }

  // Health check for tiles-only replicas, which do not serve /api. "reconnecting"
  // is not a failure: the catalog's TTL still bounds staleness meanwhile.
  pub.get("/health", (c) =>
    c.json({
      status: "ok",
      catalog: deps.catalog.listening ? "listening" : "reconnecting",
      storage: deps.storageHealth?.(),
    }),
  );
  // The public catalogue and thumbnails (D-122, D-123): no credentials, public items only.
  pub.route(
    "/",
    catalogueRoutes({
      catalogue: deps.catalogue,
      settings: deps.settings,
      storage: deps.storage,
      ogcBaseUrl: deps.ogcBaseUrl,
      pubBaseUrl,
    }),
  );

  // The OpenAPI document of /pub (D-108); pubBaseUrl is the app URL plus /pub.
  pub.get("/openapi.json", (c) =>
    c.json(groupDocument(PUB_GROUP, deps.pubBaseUrl.replace(/\/pub\/?$/, ""))),
  );

  /**
   * The preview style of one layer: its default style, or `?style=<id>`, over
   * a basemap (D-027, D-028). `?basemap=<id>` picks a basemap, `?basemap=none`
   * leaves it out; by default the default basemap. A basemap that cannot be
   * fetched is left out rather than failing the style (metadata says so).
   */
  pub.get("/layers/:slug/style.json", async (c) => {
    const who = await caller(c);
    if (who instanceof Response) return who;
    const snapshot = await deps.catalog.current();
    const layer = snapshot.layersBySlug.get(c.req.param("slug"));
    // `?map=<slug>`: the layer is read through that map (D-071).
    const via = mapFromQuery(c.req.query("map"), who, snapshot.mapsBySlug);
    // Unknown and unreadable look the same, so private layers do not leak.
    const access = layer ? layerAccess(who, layer, via, snapshot) : undefined;
    if (!layer || !access?.read) {
      return c.json(layerNotFound(c.req.param("slug")), 404);
    }

    const styleId = c.req.query("style");
    let spec = snapshot.defaultStyles.get(layer.id);
    if (styleId !== undefined) {
      spec = snapshot.stylesByLayer.get(layer.id)?.find((s) => s.id === styleId)?.spec;
      if (!spec) {
        return c.json(
          errorJson("style_not_found", `The layer has no style with id ${styleId}.`),
          422,
        );
      }
    }
    spec ??= startingStyleFor(layer);

    const requested = c.req.query("basemap");
    const basemap =
      requested === "none"
        ? undefined
        : requested
          ? snapshot.basemaps.find((b) => b.id === requested)
          : snapshot.basemaps.find((b) => b.isDefault);
    if (requested && requested !== "none" && !basemap) {
      return c.json(basemapNotFound(requested), 422);
    }

    const drawn: StyledLayer = {
      // No bounds computed over every row for a caller under a row rule (D-113).
      ...mapStyles.styled(
        metadataView(layer, access.rowFilter),
        credentialQuery(new URL(c.req.url), via?.slug),
      ),
      spec,
    };
    const style = assembleStyle({
      name: layer.title,
      base: await mapStyles.base(basemap),
      layers: [drawn],
      assets: styleAssets(snapshot, { pubBaseUrl, bundledFonts: deps.glyphs.fonts }),
      // As in a map's style; search goes through a map (D-134).
      metadata: {
        "karta:layers": [
          // Asked for by the layer itself, not through the map: so by that right here too.
          layerEntry(drawn, false, null, mapStyles.attachmentsOf(who, layer, undefined, snapshot)),
        ],
      },
    });
    // A style edit changes the document, not the layer revision (D-062): clients
    // revalidate, and the ETag keeps that cheap.
    // Where attachments are private, the document says whether this caller gets them.
    const varies = attachmentsVary(layer);
    c.header("Cache-Control", varies ? "private, no-cache" : tileCacheControl(layer, via));
    if (varies || !isPublicRead(layer, via)) c.header("Vary", "Authorization");
    return styleResponse(c, style);
  });

  /**
   * The assembled style of a saved map (D-068): its basemap, then its layers
   * in order with their chosen styles, visibility and opacity, and its saved
   * view (or a fit to the layers). A public map is anyone's; a private one
   * needs an admin token, a token or key for the map, an admin's personal
   * key, or its owner's token or personal key (D-071, D-072, D-085). Every tile URL carries `?map=<slug>`, so the tiles are
   * read through the map. `?basemap=<id>|none` overrides the map's basemap,
   * for the editor.
   */
  pub.get("/maps/:slug/style.json", async (c) => {
    const who = await caller(c);
    if (who instanceof Response) return who;
    const snapshot = await deps.catalog.current();
    const map = snapshot.mapsBySlug.get(c.req.param("slug"));
    // Unknown and unreadable look the same, so private maps do not leak.
    if (!map || !canReadMap(who, map)) {
      return c.json(
        errorJson(
          "map_not_found",
          `No map with slug ${c.req.param("slug")}, or the caller cannot read it.`,
        ),
        404,
      );
    }

    const requested = c.req.query("basemap");
    let basemap: Basemap | undefined;
    if (requested === "none") basemap = undefined;
    else if (requested) {
      basemap = snapshot.basemaps.find((b) => b.id === requested);
      if (!basemap) return c.json(basemapNotFound(requested), 422);
    } else basemap = basemapOf(map, snapshot);

    const { style, layers } = await mapStyles.map({
      who,
      map,
      snapshot,
      basemap,
      query: credentialQuery(new URL(c.req.url), map.slug),
      plain: c.req.query("plain") === "true",
    });
    // Then the same for everyone who may read it (D-071, D-170).
    const varies = layers.some((l) => attachmentsVary(l));
    if (!varies && isPublicMapRead(map, snapshot.layersById))
      c.header("Cache-Control", "public, no-cache");
    else {
      c.header("Cache-Control", "private, no-cache");
      c.header("Vary", "Authorization");
    }
    return styleResponse(c, style);
  });

  /** An uploaded font that the texts of a map's page use (D-204), for whoever reads the map. */
  pub.get("/maps/:slug/fonts/:id", async (c) => {
    const who = await caller(c);
    if (who instanceof Response) return who;
    const snapshot = await deps.catalog.current();
    const map = snapshot.mapsBySlug.get(c.req.param("slug"));
    const id = c.req.param("id");
    const font =
      map && canReadMap(who, map) && uploadedFonts(map.design).has(id)
        ? await openFont(deps.storage, snapshot.fonts, id)
        : null;
    if (!font) {
      return c.json(errorJson("font_not_found", "No such font, or it can't be read."), 404);
    }
    c.header("Vary", "Authorization");
    return imageResponse(font);
  });

  /** A picture that the saved design of a map names (D-203), for whoever reads the map. */
  pub.get("/maps/:slug/images/:name", async (c) => {
    const who = await caller(c);
    if (who instanceof Response) return who;
    const snapshot = await deps.catalog.current();
    const map = snapshot.mapsBySlug.get(c.req.param("slug"));
    const name = c.req.param("name");
    const image =
      map && canReadMap(who, map) && picturesOf(map.design).has(name)
        ? await openMapImage(deps.storage, name)
        : null;
    if (!image) {
      return c.json(errorJson("image_not_found", "No such picture, or it can't be read."), 404);
    }
    c.header("Vary", "Authorization");
    return imageResponse(image);
  });

  /**
   * Feature search through a map (D-134): its searchable layers the caller
   * reads through it, as its tiles are read, row rules included.
   */
  pub.get("/maps/:slug/search", async (c) => {
    const search = deps.search;
    const who = await caller(c);
    if (who instanceof Response) return who;
    const snapshot = await deps.catalog.current();
    const map = snapshot.mapsBySlug.get(c.req.param("slug"));
    if (!map || !canReadMap(who, map)) {
      return c.json(
        errorJson(
          "map_not_found",
          `No map with slug ${c.req.param("slug")}, or the caller cannot read it.`,
        ),
        404,
      );
    }
    const q = searchQuery(c.req.query("q"));
    if (q === undefined) {
      return c.json(
        errorJson(
          "invalid_query",
          `q must be ${SEARCH_QUERY.min} to ${SEARCH_QUERY.max} characters.`,
        ),
        400,
      );
    }
    c.header("Cache-Control", "private, no-store");
    if (!search?.data) return c.json({ results: [] });
    const decision = search.limits.features.hit((search.clientAddress ?? connectionAddress)(c));
    if (!decision.ok) return rateLimited(c, decision.retryAfterSeconds);
    return c.json({ results: await searchMap(search.data, who, map, snapshot, q) });
  });

  /**
   * What a number, a chart or a filter on the map's page shows (D-211). Only what the
   * saved design names is worked out, with the rights of whoever asks.
   */
  pub.get("/maps/:slug/data/:block", async (c) => {
    const who = await caller(c);
    if (who instanceof Response) return who;
    const snapshot = await deps.catalog.current();
    const slug = c.req.param("slug");
    const map = snapshot.mapsBySlug.get(slug);
    if (!map || !canReadMap(who, map)) {
      return c.json(
        errorJson("map_not_found", `No map with slug ${slug}, or the caller cannot read it.`),
        404,
      );
    }
    c.header("Cache-Control", "private, no-store");
    const { totals } = deps;
    const decision = totals?.limit.hit((totals.clientAddress ?? connectionAddress)(c));
    if (decision?.ok === false) return rateLimited(c, decision.retryAfterSeconds);
    if (!totals) return c.json(errorJson("block_not_found", "Totals are not served here."), 404);
    const request: BlockDataRequest = {
      who,
      map,
      snapshot,
      block: c.req.param("block"),
      bbox: c.req.query("bbox"),
      filters: c.req.query("filters"),
    };
    try {
      return c.json(await blockData(totals.service, request));
    } catch (e) {
      if (e instanceof ApiError) return apiErrorResponse(e, c);
      throw e;
    }
  });

  /**
   * A feature's photos and PDFs (D-186), of a layer by itself or through a map,
   * whose filter of the layer then counts, as in its search. Whatever the caller
   * may not know of is an empty list.
   */
  async function attachments(
    c: Context,
    ask: { slug: string; mapSlug?: string | undefined; fid: string },
  ): Promise<Response> {
    const who = await caller(c);
    if (who instanceof Response) return who;
    const snapshot = await deps.catalog.current();
    const map = ask.mapSlug === undefined ? undefined : snapshot.mapsBySlug.get(ask.mapSlug);
    if (ask.mapSlug !== undefined && (!map || !canReadMap(who, map))) {
      return c.json(
        errorJson(
          "map_not_found",
          `No map with slug ${ask.mapSlug}, or the caller cannot read it.`,
        ),
        404,
      );
    }
    const layer = snapshot.layersBySlug.get(ask.slug);
    if (
      !layer ||
      (map && !mapHasLayer(map, layer.id)) ||
      !canReadLayer(who, layer, map, snapshot)
    ) {
      return c.json(layerNotFound(ask.slug), 404);
    }
    const data = c.req.query("data");
    if (!data) return c.json(errorJson("invalid_query", "Send the feature's `data`."), 400);
    // Signed addresses, which soon stop working.
    c.header("Cache-Control", "no-store");
    const { search } = deps;
    const address = (search?.clientAddress ?? connectionAddress)(c);
    const decision = search?.limits.features.hit(address);
    if (decision?.ok === false) return rateLimited(c, decision.retryAfterSeconds);
    const found = await deps.attachments?.list({
      who,
      layer,
      via: map,
      snapshot,
      fid: ask.fid,
      data,
    });
    return c.json({ attachments: found ?? [] });
  }

  pub.get("/layers/:slug/items/:fid/attachments", (c) =>
    attachments(c, { slug: c.req.param("slug"), fid: c.req.param("fid") }),
  );
  pub.get("/maps/:slug/layers/:layerSlug/items/:fid/attachments", (c) =>
    attachments(c, {
      slug: c.req.param("layerSlug"),
      mapSlug: c.req.param("slug"),
      fid: c.req.param("fid"),
    }),
  );

  /** Place search (D-135), through the operator's geocoder; 404 when there is none. */
  pub.get("/geocode", async (c) => {
    const search = deps.search;
    if (!search?.geocoder) {
      return c.json(errorJson("geocoder_off", "Place search is not set up here."), 404);
    }
    const q = searchQuery(c.req.query("q"));
    if (q === undefined) {
      return c.json(
        errorJson(
          "invalid_query",
          `q must be ${SEARCH_QUERY.min} to ${SEARCH_QUERY.max} characters.`,
        ),
        400,
      );
    }
    const decision = search.limits.places.hit((search.clientAddress ?? connectionAddress)(c));
    if (!decision.ok) return rateLimited(c, decision.retryAfterSeconds);
    try {
      const places = await search.geocoder.search(
        q,
        preferredLanguage(c.req.header("Accept-Language")),
      );
      c.header("Cache-Control", "public, max-age=600");
      c.header("Vary", "Accept-Language");
      return c.json({ places });
    } catch (error) {
      if (!(error instanceof GeocoderError)) throw error;
      console.warn(`[karta-app] geocoder: ${error.message}`);
      return c.json(
        errorJson("geocoder_failed", "The place search did not answer. Try again later."),
        502,
      );
    }
  });

  /**
   * A data raster's TileJSON (D-105): its /pub tiles, zooms and bounds, and
   * the encoding as kartaCMS extras. Other layers have none here.
   */
  pub.get("/layers/:slug/tilejson.json", async (c) => {
    const who = await caller(c);
    if (who instanceof Response) return who;
    const snapshot = await deps.catalog.current();
    const layer = snapshot.layersBySlug.get(c.req.param("slug"));
    const via = mapFromQuery(c.req.query("map"), who, snapshot.mapsBySlug);
    if (!layer || rasterServe(layer) !== "dem" || !canReadLayer(who, layer, via, snapshot)) {
      return c.json(layerNotFound(c.req.param("slug")), 404);
    }
    const query = credentialQuery(new URL(c.req.url), via?.slug);
    c.header("Cache-Control", tileCacheControl(layer, via));
    if (!isPublicRead(layer, via)) c.header("Vary", "Authorization");
    return c.json(rasterTileJson(layer, proxyTilesUrl(pubBaseUrl, layer.slug, query)));
  });

  /**
   * A data raster's tile (D-105), or a proxied remote layer's tile (D-092),
   * by the layer. Access is checked as for other tiles (tokens, keys,
   * `?map=`, public layers); unknown, unreadable, not served here and out of
   * range all look the same. For a remote layer only the validated z/x/y
   * reach the proxy: no path, query string or header of this request goes
   * upstream.
   */
  pub.get("/layers/:slug/tiles/:z/:x/:y", async (c) => {
    const who = await caller(c);
    if (who instanceof Response) return who;
    const snapshot = await deps.catalog.current();
    const layer = snapshot.layersBySlug.get(c.req.param("slug"));
    const via = mapFromQuery(c.req.query("map"), who, snapshot.mapsBySlug);
    const tile = parseTile(c.req.param("z"), c.req.param("x"), c.req.param("y"));
    // Row rules never apply here (D-096, D-105): a layer with one for the caller
    // answers as an unreadable one, the same as an unknown one.
    const access = layer ? layerAccess(who, layer, via, snapshot) : undefined;
    if (!layer || !access?.read || access.rowFilter !== null) {
      return c.json(layerNotFound(c.req.param("slug")), 404);
    }
    if (rasterServe(layer) === "dem") {
      if (!tile || !deps.rasterTiles) return c.json(tileNotFound(), 404);
      const found = await deps.rasterTiles(
        layer,
        tile.z,
        tile.x,
        tile.y,
        c.req.header("If-None-Match"),
      );
      // Above the build's maximum zoom, or a tile it does not hold (D-079).
      if (!found) return c.json(tileNotFound(), 404);
      deps.countTile?.("raster");
      const answer = rasterTileAnswer(found, layer, via, c.req.query(BUILD_PARAM));
      if (answer.body === null) return c.body(null, 304, answer.headers);
      return c.body(answer.body as Uint8Array<ArrayBuffer>, 200, answer.headers);
    }
    const remote = layer.sourceType === "remote" ? layer.remote : undefined;
    if (
      !deps.remoteProxy ||
      !remote?.proxy ||
      !tile ||
      tile.z < Math.max(layer.minZoom, remote.options.minZoom ?? 0) ||
      tile.z > Math.min(layer.maxZoom, remote.options.maxZoom ?? Number.POSITIVE_INFINITY)
    ) {
      return c.json(tileNotFound(), 404);
    }
    const result = await deps.remoteProxy.tile({
      layer: { id: layer.id, kind: layer.kind, updatedAt: layer.updatedAt },
      remote,
      secretCiphertext: snapshot.remoteSecrets.get(layer.id),
      ...tile,
      ifNoneMatch: c.req.header("If-None-Match"),
      acceptEncoding: c.req.header("Accept-Encoding"),
      publicRead: isPublicRead(layer, via),
    });
    const { status, headers, body } = result;
    if (status < 400) deps.countTile?.("remote");
    if (body === null) return c.body(null, status as 204 | 304, headers);
    if (body instanceof Uint8Array) {
      return c.body(body as Uint8Array<ArrayBuffer>, status as 200, headers);
    }
    return c.json(body, status as 404 | 502 | 503 | 504, headers);
  });

  /**
   * A published layer's file (D-080): access is checked exactly as for its
   * tiles (tokens, keys, `?map=`, public layers), then the client is sent to a
   * short-lived pre-signed URL on the public storage host. The app handles no
   * file bytes, and the address never goes stale across rebuilds.
   */
  pub.on(["GET", "HEAD"], "/layers/:slug/build.pmtiles", async (c) => {
    const who = await caller(c);
    if (who instanceof Response) return who;
    const snapshot = await deps.catalog.current();
    const layer = snapshot.layersBySlug.get(c.req.param("slug"));
    const via = mapFromQuery(c.req.query("map"), who, snapshot.mapsBySlug);
    // Unknown, unreadable and not published look the same, as for tiles. The
    // file is read whole: a row rule cannot apply to it, so it denies (D-043).
    const access = layer ? layerAccess(who, layer, via, snapshot) : undefined;
    if (!layer || !access?.read || access.rowFilter !== null) {
      return c.json(layerNotFound(c.req.param("slug")), 404);
    }
    if (layer.mode !== "published" || layer.build?.format !== "pmtiles") {
      return c.json(
        errorJson("build_not_found", "The layer is not published as a PMTiles file."),
        404,
      );
    }
    const url = await deps.storage.presignGet(layer.build.storageKey, {
      expiresIn: deps.signedUrlTtlSeconds ?? 300,
    });
    c.header("Cache-Control", "private, max-age=60");
    if (!isPublicRead(layer, via)) c.header("Vary", "Authorization");
    return c.redirect(url, 302);
  });

  /**
   * Sprite sheets (D-063, D-065), streamed from storage. The current revision
   * is immutable; a stale one gets the current build, revalidated.
   */
  pub.get("/sprites/:slug/:revision/:file", async (c) => {
    const contentType = SPRITE_FILES[c.req.param("file")];
    const revision = c.req.param("revision");
    const spriteNotFound = errorJson(
      "sprite_not_found",
      "No such sprite file or revision, or the set is not built yet.",
    );
    if (!contentType || !/^\d{1,10}$/.test(revision)) return c.json(spriteNotFound, 404);
    const snapshot = await deps.catalog.current();
    const set = snapshot.spriteSets.find((s) => s.slug === c.req.param("slug"));
    if (!set) {
      return c.json(
        errorJson("sprite_set_not_found", `No sprite set with slug ${c.req.param("slug")}.`),
        404,
      );
    }

    const object = await deps.storage.get(under(set.storagePrefix, c.req.param("file")));
    if (!object) return c.json(spriteNotFound, 404);
    const headers: Record<string, string> = {
      "Content-Type": contentType,
      "Cache-Control": Number(revision) === set.revision ? IMMUTABLE : "no-cache",
    };
    if (object.etag) headers.ETag = `"${object.etag}"`;
    if (object.contentLength !== undefined)
      headers["Content-Length"] = String(object.contentLength);
    if (object.etag && matches(c.req.header("If-None-Match"), headers.ETag ?? "")) {
      await object.body.cancel().catch(() => {});
      return c.body(null, 304, headers);
    }
    return new Response(object.body, { status: 200, headers });
  });

  /**
   * Glyph ranges (D-064): the first font of the stack that kartaCMS has wins,
   * bundled ones from disk, uploaded ones from storage; stacks are not merged.
   */
  pub.get("/fonts/:fontstack/:file", async (c) => {
    const file = c.req.param("file");
    const range = file.endsWith(".pbf") ? file.slice(0, -4) : "";
    if (!isGlyphRange(range)) {
      return c.json(
        { error: "invalid_range", message: "The range must be one of 0-255 ... 65280-65535." },
        400,
      );
    }
    const headers = {
      "Content-Type": "application/x-protobuf",
      "Cache-Control": GLYPH_CACHE,
    };
    const fonts = parseFontStack(c.req.param("fontstack"));
    const fontNotFound = errorJson(
      "font_not_found",
      "No font of the stack is known, or none has this range.",
    );
    if (fonts.length === 0 || fonts.length > 20) return c.json(fontNotFound, 404);
    let snapshot: CatalogSnapshot | undefined;
    for (const font of fonts) {
      if (deps.glyphs.has(font)) {
        const bytes = await deps.glyphs.read(font, range);
        if (bytes) return c.body(bytes as Uint8Array<ArrayBuffer>, 200, headers);
        continue;
      }
      snapshot ??= await deps.catalog.current();
      const uploaded = snapshot.fonts.find((f) => f.name === font);
      if (!uploaded) continue;
      const object = await deps.storage.get(under(uploaded.storagePrefix, `${range}.pbf`));
      if (object) {
        const length =
          object.contentLength !== undefined
            ? { "Content-Length": String(object.contentLength) }
            : {};
        return new Response(object.body, { status: 200, headers: { ...headers, ...length } });
      }
    }
    return c.json(fontNotFound, 404);
  });

  return pub;
}

// --- OpenAPI (D-109) -----------------------------------------------------------------
// The handlers read these query parameters one by one, ignoring any others;
// the objects below describe them.

const mapParam = z.string().optional().meta({
  description:
    "The slug of a map the layer is read through (D-071): a public map, or one the token is for, makes its layers readable. Tile URLs in the answer carry it on.",
});
const apiKeyParam = z.string().optional().meta({
  description:
    "An API key (`karta_…`), for clients that cannot send headers. Prefer exchanging the key for a tile token.",
});
const basemapParam = z.string().optional().meta({
  description: "A basemap id, or `none` for no basemap. By default: see the route.",
});

/** `GET /pub/layers/:slug/style.json`. */
const LayerStyleQuery = z.object({
  map: mapParam,
  style: z.string().optional().meta({
    description: "A style id of the layer; by default the layer's default style.",
  }),
  basemap: basemapParam,
  api_key: apiKeyParam,
});

/** `GET /pub/maps/:slug/style.json`. */
const MapStyleQuery = z.object({
  basemap: basemapParam,
  plain: z.enum(["true", "false"]).optional().meta({
    description:
      "`true` leaves out what the map changes in its basemap, and its scene (D-205): for an editor that shows changes of its own.",
  }),
  api_key: apiKeyParam,
});

/** The tile, TileJSON and file routes of a layer. */
const LayerQuery = z.object({ map: mapParam, api_key: apiKeyParam });

/** The top of an assembled MapLibre style; the rest follows the MapLibre style spec. */
const styleFields = {
  version: z.literal(8),
  name: z.string(),
  sources: z.record(z.string(), z.looseObject({ type: z.string() })),
  layers: z.array(z.looseObject({ id: z.string(), type: z.string() })).meta({
    description: `The basemap's layers, then ${APP_NAME}'s, named \`karta:<layer slug>:<style layer id>\`; on a map, some of these may be below the basemap's names or buildings (D-205).`,
  }),
  sprite: z
    .union([z.string(), z.array(z.strictObject({ id: z.string(), url: z.string() }))])
    .optional()
    .meta({ description: "The basemap's sprite, then one `karta-<slug>` entry per sprite set." }),
  glyphs: z
    .string()
    .optional()
    .meta({
      description: `A vector basemap's own glyphs, otherwise ${APP_NAME}'s \`/pub/fonts/…\`.`,
    }),
  center: z.array(z.number()).optional(),
  zoom: z.number().optional(),
  bearing: z.number().optional(),
  pitch: z.number().optional(),
};

const styleMetadataFields = {
  "karta:basemap": Uuid.nullable().meta({ description: "The basemap drawn; null for none." }),
  "karta:basemapStatus": z.enum(["ok", "unavailable", "none"]).meta({
    description: "`unavailable`: the basemap's style could not be fetched and is left out.",
  }),
  "karta:fonts": z.array(z.string()).meta({
    description: "Font-stack names usable in `text-font` with these glyphs.",
  }),
};

export const LayerEntrySchema = named(
  "StyledLayer",
  "One layer of an assembled style, for a layer switcher, popups and the legend.",
  z.strictObject({
    layerId: Uuid,
    slug: z.string(),
    title: z.string(),
    styleLayerIds: z.array(z.string()),
    visible: z.boolean(),
    opacity: z.number(),
    searchable: z.boolean(),
    popupTitle: z.string().nullable().meta({
      description:
        "The attribute whose value heads a feature's popup (D-158); null: the layer's title.",
    }),
    fields: z.array(FieldViewSchema).meta({
      description:
        "How attributes are shown, in order (D-158), with each one's kind. Attributes without settings are not listed. `popup: false` only leaves one out of popups.",
    }),
    legend: LegendSettingsSchema.nullable().meta({
      description: "The legend settings of the style drawn (D-161); null when it has none.",
    }),
    group: Uuid.nullable().meta({
      description:
        "The map's group it stands in (D-174), one of `karta:groups`; null for none, and in a layer's own style.",
    }),
    filtered: z.literal(true).optional().meta({
      description:
        "The map shows only some rows of the layer (D-175): each of its style layers' `filter` says which. Absent when it shows all.",
    }),
    interaction: LayerInteractionSchema.optional().meta({
      description:
        "What a click on its features and the pointer over them do on this map (D-206); absent: a popup with the fields.",
    }),
    attachments: z
      .strictObject({
        data: z.string().meta({
          description: "Which data the tiles show: send it with a feature's id to ask for its own.",
        }),
        idAttribute: z.string().nullable().meta({
          description:
            "The attribute that holds the feature's id; null: it is the id of the tile's feature.",
        }),
      })
      .optional()
      .meta({
        description:
          "The features may have photos and PDFs (D-186), and this caller gets them. Absent otherwise, and for a published layer built before builds said which data they hold.",
      }),
  }),
);

const LayerStyleSchema = z.looseObject({
  ...styleFields,
  metadata: z.looseObject({
    ...styleMetadataFields,
    "karta:layers": z.tuple([LayerEntrySchema]).meta({
      description:
        "The layer, as in a map's style. `searchable` is false: search goes through a map.",
    }),
  }),
});

const MapStyleSchema = z.looseObject({
  ...styleFields,
  metadata: z.looseObject({
    ...styleMetadataFields,
    "karta:map": Uuid,
    "karta:mapSlug": z.string(),
    "karta:description": z.string().nullable(),
    "karta:visibility": z.enum(["public", "private"]),
    "karta:note": z.string().optional().meta({
      description:
        "What the operator says on public maps by people who signed up by themselves (D-208); absent on others.",
    }),
    "karta:search": z.strictObject({ features: z.boolean(), places: z.boolean() }).meta({
      description:
        "Whether `/pub/maps/{slug}/search` finds anything here (D-134), and whether `/pub/geocode` is set up (D-135).",
    }),
    "karta:layers": z.array(LayerEntrySchema).meta({
      description: "For a layer switcher: the style layers that make up each map layer, in order.",
    }),
    "karta:groups": z.array(MapGroupSchema).meta({
      description:
        "The groups of the layers in `karta:layers` (D-174), bottom first. A group's layers stand next to each other; `folded` is how it starts.",
    }),
    "karta:design": MapDesignSchema.optional().meta({
      description: "How the map's page looks (D-202). Absent for a map without a design.",
    }),
    "karta:images": z.string().optional().meta({
      description: "The address that a picture's name follows; beside a design.",
    }),
    "karta:basemaps": z
      .array(z.strictObject({ id: Uuid, name: z.string() }))
      .optional()
      .meta({
        description:
          "The basemaps its page lets visitors choose from, for `?basemap=`, the map's own first; beside a design.",
      }),
  }),
});

const DataRasterTileJson = named(
  "DataRasterTileJson",
  "TileJSON 3.0.0 of a data raster, whose tiles encode values in RGB (D-103, D-105).",
  z.strictObject({
    tilejson: z.literal("3.0.0"),
    name: z.string(),
    description: z.string().optional(),
    attribution: z.string().optional(),
    scheme: z.literal("xyz"),
    tiles: z.array(z.string()),
    minzoom: z.number().int(),
    maxzoom: z.number().int(),
    bounds: z.tuple([z.number(), z.number(), z.number(), z.number()]),
    center: z.tuple([z.number(), z.number(), z.number()]),
    format: z.enum(["png", "jpeg", "webp", "avif"]),
    "karta:tileEncoding": z.literal("dem").optional(),
    "karta:encoding": z
      .strictObject({
        scale: z.number(),
        offset: z.number(),
        redFactor: z.number(),
        greenFactor: z.number(),
        blueFactor: z.number(),
        baseShift: z.number(),
      })
      .optional()
      .meta({
        description:
          'value = (R × 65536 + G × 256 + B) × scale + offset; code 0 is nodata. The factors are MapLibre\'s `encoding: "custom"`.',
      }),
  }),
);

const layerMissing = (when: string): ErrorDoc => ({ status: 404, code: "layer_not_found", when });
const tileMissing: ErrorDoc = {
  status: 404,
  code: "tile_not_found",
  when: "The layer is readable but has no such tile here: not a data raster or proxied remote layer, out of its zoom range, or missing upstream.",
};
const basemapMissing: ErrorDoc = {
  status: 422,
  code: "basemap_not_found",
  when: "No basemap with the `basemap` id.",
};
const tokenErrors: ErrorDoc[] = [
  {
    status: 401,
    code: "expired_token",
    when: "The tile token has expired; get a new one. `WWW-Authenticate` is set.",
  },
  { status: 401, code: "invalid_api_key", when: "The API key is unknown, revoked or expired." },
];
const styleHeaders = {
  ETag: "A strong hash of the document.",
  "Cache-Control": "`no-cache` (public or private): revalidate with `If-None-Match`.",
  Vary: "`Authorization`, when the answer depends on the caller.",
};
const notModified = { description: "The client's copy, named in `If-None-Match`, is current." };

/** OpenAPI descriptions of this file's routes (D-109); see src/openapi/types.ts. */
const SearchQuery = z.object({
  q: z
    .string()
    .meta({ description: `The text, ${SEARCH_QUERY.min} to ${SEARCH_QUERY.max} characters.` }),
  api_key: apiKeyParam,
});
const PlaceQuery = z.object({
  q: z
    .string()
    .meta({ description: `The text, ${SEARCH_QUERY.min} to ${SEARCH_QUERY.max} characters.` }),
});
const Bbox = z
  .tuple([z.number(), z.number(), z.number(), z.number()])
  .meta({ description: "[west, south, east, north] in WGS84." });
const SearchResults = named(
  "MapSearchResults",
  "Features found through a map (D-134).",
  z.strictObject({
    results: z.array(
      z.strictObject({
        layerId: Uuid,
        layerSlug: z.string(),
        layerTitle: z.string(),
        featureId: z.union([z.string(), z.number()]).nullable(),
        attribute: z.string().meta({ description: "The first searchable attribute that matched." }),
        value: z.string(),
        bbox: Bbox.nullable(),
      }),
    ),
  }),
);
const PlaceResults = named(
  "Places",
  "Places from the operator's geocoder (D-135).",
  z.strictObject({
    places: z.array(
      z.strictObject({
        label: z.string(),
        point: z.tuple([z.number(), z.number()]).meta({ description: "[longitude, latitude]." }),
        bbox: Bbox.nullable(),
      }),
    ),
  }),
);
const invalidBlockQuery: ErrorDoc = {
  status: 400,
  code: "invalid_query",
  when: "`bbox` or `filters` is not of its form.",
};
const invalidQuery: ErrorDoc = {
  status: 400,
  code: "invalid_query",
  when: `\`q\` is missing, shorter than ${SEARCH_QUERY.min} or longer than ${SEARCH_QUERY.max} characters.`,
};
const rateLimitedDoc: ErrorDoc = {
  status: 429,
  code: "rate_limited",
  when: "Too many searches from this address; `Retry-After` says when to try again.",
};

const BlockDataQuery = z.object({
  ...blockDataQuery,
  api_key: apiKeyParam,
});

const AttachmentsQuery = z.object({
  data: z.string().meta({
    description: "`attachments.data` of the layer in the style that shows the feature.",
  }),
  api_key: apiKeyParam,
});
const AttachmentsBody = z.strictObject({ attachments: z.array(PublicAttachmentSchema) });
const dataMissing: ErrorDoc = { status: 400, code: "invalid_query", when: "`data` is missing." };
const ATTACHMENTS =
  "Photos in two sizes without metadata, and PDFs as downloads (D-186, D-187), at signed addresses that work for a few minutes. Empty when there are none, when the layer's attachments are off or private to someone else, when `data` is of data that was replaced, for two minutes after the tiles changed to new data, and for a feature the caller can't read. Counted with the map searches: 60 a minute per client address.";

export const pubDocs: RouteDoc[] = [
  {
    method: "get",
    path: "/maps/:slug/fonts/:id",
    operationId: "getMapPageFont",
    tag: "Styles",
    summary: "A font of a map's page",
    description:
      "An uploaded font that the map's saved design uses for its texts (D-204), for whoever may read the map. A private map's needs the same credentials as its style.",
    auth: "tile",
    stability: "stable",
    params: { slug: "The map's slug.", id: "The font's id, from the design." },
    responses: fontAnswer,
    errors: [
      ...tokenErrors,
      {
        status: 404,
        code: "font_not_found",
        when: "The caller can't read the map, or its design doesn't use the font.",
      },
    ],
  },
  {
    method: "get",
    path: "/maps/:slug/images/:name",
    operationId: "getMapPagePicture",
    tag: "Styles",
    summary: "A picture on a map's page",
    description:
      "A picture that the map's saved design names (D-203), for whoever may read the map. A private map's needs the same credentials as its style.",
    auth: "tile",
    stability: "stable",
    params: { slug: "The map's slug.", name: "The picture's name." },
    responses: imageAnswer,
    errors: [
      ...tokenErrors,
      {
        status: 404,
        code: "image_not_found",
        when: "The caller can't read the map, or its design doesn't name the picture.",
      },
    ],
  },
  {
    method: "get",
    path: "/maps/:slug/search",
    operationId: "searchMap",
    tag: "Search",
    summary: "Search a map's features",
    description: [
      "Finds features of the map's searchable layers whose searchable attributes contain `q`, ignoring case (D-134). Each layer is read through the map, as its tiles are: layers the caller can't read are not searched, and row rules apply. Where the map shows only some rows of a layer, only those are found (D-175).",
      "",
      "At most 5 results per layer and 10 layers, in map order; 60 searches a minute per client address.",
    ].join("\n"),
    auth: "tile",
    stability: "stable",
    params: { slug: "The map's slug." },
    query: SearchQuery,
    responses: { 200: { description: "The features found.", schema: SearchResults } },
    errors: [
      ...tokenErrors,
      invalidQuery,
      { status: 404, code: "map_not_found", when: "No such map, or the caller cannot read it." },
      rateLimitedDoc,
      ...overloadErrors,
    ],
  },
  {
    method: "get",
    path: "/maps/:slug/data/:block",
    operationId: "getMapBlockData",
    tag: "Map numbers",
    summary: "What a number, chart or filter on a map's page shows",
    description: [
      "Works out one `number`, `chart` or `filter` block of the map's saved design from the rows of its layer (D-211). The layer is read through the map, as its tiles are: row rules and the map's own filter apply. A caller chooses the box and the values of the map's own filters, nothing else.",
      "",
      "Answers are kept for a minute. A query that takes longer than `KARTA_TOTALS_TIMEOUT_SECONDS` is refused, never estimated. 1200 requests a minute per client address.",
    ].join("\n"),
    auth: "tile",
    stability: "stable",
    params: { slug: "The map's slug.", block: "The block's id in the design." },
    query: BlockDataQuery,
    responses: { 200: { description: "By `kind`.", schema: BlockDataBody } },
    errors: [
      ...tokenErrors,
      invalidBlockQuery,
      {
        status: 400,
        code: "invalid_filter",
        when: "`filters` names a block that filters nothing, or a value that doesn't fit its field.",
      },
      { status: 404, code: "map_not_found", when: "No such map, or the caller cannot read it." },
      {
        status: 404,
        code: "block_not_found",
        when: "The design has no such block, or the caller can't read its layer.",
      },
      {
        status: 422,
        code: "block_not_usable",
        when: "The field is gone or of another type, or the layer has no rows in Karta.",
      },
      rateLimitedDoc,
      { status: 503, code: "totals_timed_out", when: "Too much data to add up in time." },
      { status: 503, code: "totals_busy", when: "Too many totals are being worked out." },
      serverBusy,
    ],
  },
  {
    method: "get",
    path: "/layers/:slug/items/:fid/attachments",
    operationId: "listFeatureAttachments",
    tag: "Attachments",
    summary: "List a feature's photos and PDFs",
    description: `${ATTACHMENTS} Read as the layer's tiles are, without a map; row rules apply.`,
    auth: "tile",
    stability: "stable",
    params: { slug: "The layer's slug.", fid: "The feature id." },
    query: AttachmentsQuery,
    responses: { 200: { description: "The attachments, in order.", schema: AttachmentsBody } },
    errors: [
      ...tokenErrors,
      dataMissing,
      layerMissing("No such layer, or the caller cannot read it."),
      rateLimitedDoc,
      ...overloadErrors,
    ],
  },
  {
    method: "get",
    path: "/maps/:slug/layers/:layerSlug/items/:fid/attachments",
    operationId: "listMapFeatureAttachments",
    tag: "Attachments",
    summary: "List a feature's photos and PDFs through a map",
    description: `${ATTACHMENTS} Read through the map, as its tiles are; row rules apply, and where the map shows only some rows of the layer, only those have any (D-175).`,
    auth: "tile",
    stability: "stable",
    params: { slug: "The map's slug.", layerSlug: "The layer's slug.", fid: "The feature id." },
    query: AttachmentsQuery,
    responses: { 200: { description: "The attachments, in order.", schema: AttachmentsBody } },
    errors: [
      ...tokenErrors,
      dataMissing,
      { status: 404, code: "map_not_found", when: "No such map, or the caller cannot read it." },
      layerMissing("The map has no such layer, or the caller cannot read it."),
      rateLimitedDoc,
      ...overloadErrors,
    ],
  },
  {
    method: "get",
    path: "/geocode",
    operationId: "searchPlaces",
    tag: "Search",
    summary: "Search places",
    description: [
      "Asks the operator's geocoder (`KARTA_GEOCODER_URL`, D-135) for places, in the language of `Accept-Language`. karta-app makes the request itself, through its outbound guard.",
      "",
      "30 searches a minute per client address; answers are cached for 10 minutes.",
    ].join("\n"),
    auth: "public",
    stability: "stable",
    query: PlaceQuery,
    responses: { 200: { description: "The places found.", schema: PlaceResults } },
    errors: [
      invalidQuery,
      { status: 404, code: "geocoder_off", when: "No geocoder is set up." },
      rateLimitedDoc,
      {
        status: 502,
        code: "geocoder_failed",
        when: "The geocoder failed or did not answer GeoJSON.",
      },
    ],
  },
  {
    method: "get",
    path: "/layers/:slug/style.json",
    operationId: "getLayerStyle",
    tag: "Styles",
    summary: "A layer's style, ready to load",
    description:
      "A MapLibre style with the layer, in its default style or `?style=`, over a basemap: the default basemap, `?basemap=<id>`, or none with `?basemap=none`. Sprites and glyphs point to /pub. A basemap whose style cannot be fetched is left out (`karta:basemapStatus`).",
    auth: "tile",
    stability: "stable",
    params: { slug: "The layer's slug." },
    query: LayerStyleQuery,
    responses: {
      200: { description: "The style.", schema: LayerStyleSchema, headers: styleHeaders },
      304: notModified,
    },
    errors: [
      ...tokenErrors,
      layerMissing("No such layer, or the caller cannot read it."),
      { status: 422, code: "style_not_found", when: "The layer has no style with the `style` id." },
      basemapMissing,
    ],
  },
  {
    method: "get",
    path: "/maps/:slug/style.json",
    operationId: "getMapStyle",
    tag: "Styles",
    summary: "A map's style, ready to load",
    description: [
      "The assembled MapLibre style of a saved map (D-068): its basemap, then its layers in order with their styles, visibility and opacity, and its saved view (or a view that fits the layers).",
      "",
      "A public map is anyone's. A private one needs an admin's token, a token or key for the map, or its owner's token or personal key (D-071, D-072, D-085). Layers the caller cannot read are left out. Every tile URL carries `?map=<slug>`, so tiles are read through the map.",
      "",
      "A layer the map filters (D-175) has the filter in each of its style layers. It is for display: the tiles hold every row the caller may read.",
      "",
      "What the map changes in its own basemap, and its globe, sky, light and terrain (D-205), are in the document.",
      "",
      "`?basemap=<id>` or `?basemap=none` overrides the map's basemap.",
    ].join("\n"),
    auth: "tile",
    stability: "stable",
    params: { slug: "The map's slug." },
    query: MapStyleQuery,
    responses: {
      200: { description: "The style.", schema: MapStyleSchema, headers: styleHeaders },
      304: notModified,
    },
    errors: [
      ...tokenErrors,
      { status: 404, code: "map_not_found", when: "No such map, or the caller cannot read it." },
      basemapMissing,
    ],
  },
  {
    method: "get",
    path: "/layers/:slug/tilejson.json",
    operationId: "getDataRasterTileJson",
    tag: "Raster data",
    summary: "A data raster's TileJSON",
    description:
      "For a raster layer whose values are encoded in RGB (D-105): its /pub tile URL, zooms, bounds and encoding. Other layers have their TileJSON on /ogc.",
    auth: "tile",
    stability: "stable",
    params: { slug: "The layer's slug." },
    query: LayerQuery,
    responses: {
      200: {
        description: "The TileJSON.",
        schema: DataRasterTileJson,
        headers: { "Cache-Control": "As for the layer's tiles." },
      },
    },
    errors: [
      ...tokenErrors,
      layerMissing("No such layer, not a data raster, or the caller cannot read it."),
    ],
  },
  {
    method: "get",
    path: "/layers/:slug/tiles/:z/:x/:y",
    operationId: "getPubLayerTile",
    tag: "Raster data",
    summary: "A data raster's or proxied remote layer's tile",
    description: [
      "- **Data raster** (D-105): a tile of the build's display tiles, PNG or WebP as the TileJSON's `format` says.",
      "- **Remote layer through the proxy** (D-092): the upstream tile, fetched with only these z/x/y; nothing else of the request goes upstream. A missing vector tile is 204, a missing raster tile 404.",
      "",
      "Access is checked as for other tiles: tokens, keys, `?map=`, public layers. A layer with a row rule for the caller is refused: row rules never apply here. Unknown and unreadable layers answer `layer_not_found`; a tile not served here, or out of the zoom range, `tile_not_found`.",
    ].join("\n"),
    auth: "tile",
    stability: "stable",
    params: {
      slug: "The layer's slug.",
      z: "Zoom level.",
      x: "Column.",
      y: "Row, from the top (XYZ).",
    },
    query: LayerQuery,
    responses: {
      200: {
        description:
          "The tile: an image for a raster, a Mapbox Vector Tile for a vector remote layer (possibly with `Content-Encoding: gzip`).",
        contentType: "image/png",
        headers: {
          "Content-Type":
            "The tile's media type, e.g. `image/webp` or `application/vnd.mapbox-vector-tile`.",
          ETag: "A hash of the tile, or the upstream's ETag.",
          "Cache-Control":
            "The layer's tile caching; for a remote tile, the upstream's max-age capped at a day.",
        },
      },
      204: { description: "A proxied vector layer has no tile here." },
      304: notModified,
    },
    errors: [
      ...tokenErrors,
      layerMissing(
        "No such layer, or the caller cannot read it (a row rule for the caller counts as unreadable).",
      ),
      tileMissing,
      { status: 502, code: "upstream_error", when: "The remote server could not be read." },
      {
        status: 503,
        code: "upstream_busy",
        when: "The remote server is busy; `Retry-After` says when to try again.",
      },
      { status: 504, code: "upstream_timeout", when: "The remote server did not answer in time." },
    ],
  },
  {
    method: "get",
    path: "/layers/:slug/build.pmtiles",
    operationId: "getLayerPmtiles",
    tag: "Files",
    summary: "A published layer's PMTiles file",
    description:
      "Checks access as for the layer's tiles, then redirects to a short-lived signed URL on the storage host (D-080); PMTiles clients then send their range requests there. The address stays the same across rebuilds. A layer with a row rule for the caller is refused: a file cannot be filtered (D-043). `HEAD` works too.",
    auth: "tile",
    stability: "stable",
    params: { slug: "The layer's slug." },
    query: LayerQuery,
    responses: {
      302: {
        description: "To the file.",
        headers: {
          Location: "The signed URL; valid for 300 seconds by default.",
          "Cache-Control": "`private, max-age=60`.",
        },
      },
    },
    errors: [
      ...tokenErrors,
      layerMissing("No such layer, or the caller cannot read the whole layer."),
      { status: 404, code: "build_not_found", when: "The layer is not published as PMTiles." },
    ],
  },
  {
    method: "get",
    path: "/sprites/:slug/:revision/:file",
    operationId: "getSprite",
    tag: "Sprites and glyphs",
    summary: "A sprite sheet",
    description:
      "A file of a sprite set's current build (D-063). Sprites are public: no token is read (D-065). Styles name the current revision, which is cached for a year; another revision gets the current build, revalidated.",
    auth: "public",
    stability: "stable",
    params: {
      slug: "The sprite set's slug.",
      revision: "The build revision, as in the style's sprite URL.",
      file: "`sprite.json`, `sprite.png`, `sprite@2x.json` or `sprite@2x.png`.",
    },
    responses: {
      200: {
        description: "The sheet (PNG) or its index (JSON).",
        contentType: "image/png",
        headers: {
          "Content-Type": "`image/png` or `application/json`.",
          ETag: "The stored file's ETag.",
          "Cache-Control": "Immutable for the current revision, `no-cache` otherwise.",
        },
      },
      304: notModified,
    },
    errors: [
      { status: 404, code: "sprite_set_not_found", when: "No sprite set with this slug." },
      {
        status: 404,
        code: "sprite_not_found",
        when: "No such file or revision, or the set is not built yet.",
      },
    ],
  },
  {
    method: "get",
    path: "/fonts/:fontstack/:file",
    operationId: "getGlyphs",
    tag: "Sprites and glyphs",
    summary: "A glyph range",
    description: `Glyphs of one range for a font stack (D-064): the first font of the stack that ${APP_NAME} has, bundled or uploaded, answers; stacks are not merged. Glyphs are public: no token is read (D-065).`,
    auth: "public",
    stability: "stable",
    params: {
      fontstack: "Font names separated by commas, e.g. `Noto Sans Regular,Open Sans Regular`.",
      file: "`<start>-<end>.pbf`: a range of 256 code points, `0-255` to `65280-65535`.",
    },
    responses: {
      200: {
        description: "The glyphs, as a protocol buffer.",
        contentType: "application/x-protobuf",
        headers: { "Cache-Control": "`public, max-age=86400`." },
      },
    },
    errors: [
      { status: 400, code: "invalid_range", when: "`file` is not a valid range." },
      {
        status: 404,
        code: "font_not_found",
        when: "No font of the stack is known, or none has the range.",
      },
    ],
  },
];
