import { createHash } from "node:crypto";
import type { RowRule } from "@karta/job-types/row-rule";
import { type Context, Hono } from "hono";
import { cors } from "hono/cors";
import { basePath } from "hono/route";
import type { CachedLayer, CachedMap, CatalogSnapshot } from "../catalog/cache.js";
import { featureCrs } from "../data/crs.js";
import { ParamError } from "../data/params.js";
import type { DataService } from "../data/service.js";
import type { CountTile } from "../metrics/requests.js";
import { overloaded } from "../net/overload.js";
import {
  featureCollectionFields,
  featureCollectionText,
  featureText,
  isFeatureCollection,
  itemLinks,
  itemsLinks,
  queryables,
  withFeatures,
} from "../ogc/features.js";
import {
  DEFAULT_MAX_LIMIT,
  InvalidParameter,
  itemRequest,
  itemsRequest,
  metadataRequest,
} from "../ogc/items-query.js";
import { conformance, landingPage, tileMatrixSets } from "../ogc/landing.js";
import { MEDIA } from "../ogc/links.js";
import { openApiDocument } from "../ogc/openapi.js";
import {
  collection,
  isMapCollection,
  mapTileset,
  mapTilesetsList,
  mapTilesetUrl,
  metadataView,
  rasterTileJson,
  stylesList,
  tileJson,
  tileset,
  tilesetsList,
  zoomRange,
} from "../ogc/tileset.js";
import { MAX_TILE_MATRIX, WEB_MERCATOR_QUAD_ID, webMercatorQuad } from "../ogc/tms.js";
import { errorForLog } from "../reason.js";
import { assembleStyle } from "../styles/assemble.js";
import { styleAssets } from "../styles/assets.js";
import { mapTilesUrl, rasterSource } from "../styles/raster.js";
import {
  BUILD_PARAM,
  builtTileCacheControl,
  isListedFor,
  isPublicRead,
  layerAccess,
  mapFromQuery,
  tileCacheControl,
} from "../tiles/access.js";
import { gzipTile } from "../tiles/gzip.js";
import type { RasterTileReader } from "../tiles/pmtiles.js";
import { credentialQuery } from "../tiles/query.js";
import { rasterServe, rasterTileAnswer, rasterTileFormat } from "../tiles/raster.js";
import type { TileCaller, TileCatalog, TileService, TileTokenService } from "../tiles/types.js";

/** The catalog parts the styles need beside the tile path's. */
export interface OgcCatalog {
  layerBySlug: TileCatalog["layerBySlug"];
  current(): Promise<
    Pick<
      CatalogSnapshot,
      | "layersBySlug"
      | "stylesByLayer"
      | "spriteSets"
      | "fonts"
      | "mapsById"
      | "mapsBySlug"
      | "permissionsByTeam"
    >
  >;
}

export interface OgcDeps {
  /** Whether everything public is listed, whatever `listed` says (D-208). Default: no. */
  listAll?: (() => Promise<boolean>) | undefined;
  catalog: OgcCatalog;
  /** Live or cached by the layer's mode (src/tiles/cached.ts). */
  tiles: TileService;
  /**
   * Imagery rasters' map tiles, from the build's display tiles (D-102, D-105).
   * Without it, map tiles answer 404.
   */
  rasterTiles?: RasterTileReader | undefined;
  tokens: TileTokenService;
  /** Counts the tiles answered (D-183); absent: not counted. */
  countTile?: CountTile | undefined;
  /** Public URL of /ogc, e.g. http://localhost:5173/ogc, no trailing slash. */
  baseUrl: string;
  /** Public URL of /pub, for the sprites and glyphs in styles (D-066). */
  pubBaseUrl: string;
  /** Names of the bundled fonts (D-064). */
  bundledFonts: readonly string[];
  /**
   * OGC API - Features (D-087, D-088). Without it, no collection offers
   * features and the items routes answer 404.
   */
  features?: OgcFeatures | undefined;
}

/** What the Features routes need from the data service and the configuration. */
export interface OgcFeatures {
  data: Pick<DataService, "features" | "feature" | "temporalExtent" | "knowCrs">;
  /** The most features a page holds (KARTA_FEATURES_MAX_LIMIT); 10,000 by default. */
  maxLimit?: number | undefined;
  /** EPSG codes offered beside the standard list (KARTA_FEATURES_EXTRA_CRS). */
  extraCrs?: readonly number[] | undefined;
}

/** OGC-style exception report (OGC API Common Part 1, /req/core/http-status-codes). */
function exception(
  c: Context,
  status: 400 | 401 | 404 | 500 | 503,
  code: string,
  description: string,
) {
  return c.json({ code, description }, status);
}

/**
 * What nobody expected under /ogc, in OGC's shape: the error goes to the log, and the answer
 * says nothing of it. Also for what fails before the request reaches these routes.
 */
export function ogcFailure(c: Context, error: unknown) {
  const busy = overloaded(c, error);
  if (busy) {
    const code = busy.code === "server_busy" ? "ServerBusy" : "QueryTimedOut";
    return exception(c, 503, code, busy.message);
  }
  console.error(`[karta-app] ${errorForLog(error)}`);
  return exception(c, 500, "ServerError", "The server failed to answer the request.");
}

function notFound(c: Context) {
  // Unknown and unreadable layers get the same answer, so private slugs do not leak.
  return exception(c, 404, "NotFound", "The requested resource does not exist.");
}

/** The q-value the Accept header gives a media type, by its most specific match. */
function acceptQ(accept: string | undefined, mediaType: string): number {
  if (!accept) return 1;
  const [type] = mediaType.split("/");
  let best = -1;
  let q = 0;
  for (const part of accept.split(",")) {
    const [range = "", ...params] = part.split(";").map((s) => s.trim().toLowerCase());
    const specificity =
      range === mediaType ? 3 : range === `${type}/*` ? 2 : range === "*/*" ? 1 : 0;
    if (specificity === 0 || specificity < best) continue;
    const qParam = params.find((p) => p.startsWith("q="));
    const value = qParam ? Number(qParam.slice(2)) : 1;
    if (specificity > best || value > q) q = Number.isFinite(value) ? value : 0;
    best = specificity;
  }
  return q;
}

/** A weak ETag over a response body (RFC 9110 §8.8.3). */
function weakEtag(text: string): string {
  return `W/"${createHash("sha256").update(text).digest("base64url").slice(0, 27)}"`;
}

/** Whether If-None-Match holds the ETag, by the weak comparison (RFC 9110 §13.1.2). */
function matches(ifNoneMatch: string | undefined, etag: string): boolean {
  if (!ifNoneMatch) return false;
  if (ifNoneMatch.trim() === "*") return true;
  const opaque = (t: string) => t.trim().replace(/^W\//, "");
  return ifNoneMatch.split(",").some((t) => opaque(t) === opaque(etag));
}

/** A non-negative decimal integer as written in a path segment, else undefined. */
function pathInteger(s: string): number | undefined {
  if (!/^\d{1,10}$/.test(s)) return undefined;
  return Number(s);
}

/**
 * `/ogc`: only what the OGC standards define (D-053). OGC API - Tiles Part 1
 * (OGC 20-057) over the layers in the catalog cache, with TileJSON beside the
 * tileset metadata. Catalog data comes only from the in-memory cache and the
 * caller only from the token's signature and expiry or the cached API key: no
 * database round trip besides the tile itself (rule 2, D-044). `?map=<slug>`
 * on a collection's routes names the map the request comes through (D-071).
 * OGC API - Features (D-087, D-088) serves the vector layers from a table:
 * those requests read their features from the source table through the data
 * service, one SQL statement per page.
 */
export function ogcRoutes(deps: OgcDeps): Hono {
  const base = deps.baseUrl.replace(/\/+$/, "");
  const ogc = new Hono();

  // Map clients on other origins read /ogc. Credentials are bearer tokens,
  // never cookies, so any origin is safe.
  ogc.use(
    "*",
    cors({
      origin: "*",
      allowMethods: ["GET", "HEAD", "OPTIONS"],
      allowHeaders: ["Authorization", "If-None-Match", "Accept"],
      exposeHeaders: [
        "ETag",
        "WWW-Authenticate",
        "Retry-After",
        "X-Karta-Cache",
        "X-Karta-Build",
        "Content-Crs",
      ],
      maxAge: 86400,
    }),
  );

  // Mounted with app.route("/ogc", ...), get("/") matches /ogc but not /ogc/;
  // the OGC test suite asks for both, so the landing page answers on both.
  ogc.use("*", async (c, next) => {
    const mount = basePath(c);
    if (
      mount !== "/" &&
      c.req.path === `${mount}/` &&
      (c.req.method === "GET" || c.req.method === "HEAD")
    ) {
      return c.json(landingPage(base));
    }
    await next();
  });

  ogc.onError((e, c) => ogcFailure(c, e));

  /** The caller, or a 401 response for a bad credential. */
  async function caller(c: Context): Promise<TileCaller | Response> {
    const auth = await deps.tokens.authenticate(c.req.raw);
    if (auth.ok) return auth.caller;
    const description =
      auth.error === "expired_token"
        ? "The token has expired."
        : auth.error === "invalid_api_key"
          ? "The API key is not valid."
          : "The token is not valid.";
    c.header(
      "WWW-Authenticate",
      `Bearer error="invalid_token", error_description="${description}"`,
    );
    return c.json({ code: auth.error, description, error: auth.error }, 401);
  }

  interface Readable {
    layer: CachedLayer;
    /** The map named by `?map=` (D-071), if the caller can read it (D-223). */
    via: CachedMap | undefined;
    /** The caller's row rule on the layer (D-084); null: the whole layer. */
    rowFilter: RowRule | null;
  }

  /**
   * The layer named in the path, if the caller may read it, directly or
   * through the map named by `?map=`; else a 401 or 404 response. `as`
   * narrows it to vector collections or to map (imagery) collections: a
   * raster at a vector address, and the other way round, is not found.
   */
  async function readableLayer(
    c: Context,
    as: "any" | "vector" | "map" = "any",
  ): Promise<Readable | Response> {
    const who = await caller(c);
    if (who instanceof Response) return who;
    const layer = await deps.catalog.layerBySlug(c.req.param("collectionId") ?? "");
    const snapshot = await deps.catalog.current();
    const via = mapFromQuery(c.req.query("map"), who, snapshot.mapsBySlug);
    // Remote layers are not OGC collections: /ogc neither lists nor serves them (D-091).
    if (!layer || !isOgcCollection(layer)) return notFound(c);
    if (as === "vector" && layer.kind !== "vector") return notFound(c);
    if (as === "map" && !isMapCollection(layer)) return notFound(c);
    const access = layerAccess(who, layer, via, snapshot);
    if (!access.read) return notFound(c);
    return { layer, via, rowFilter: access.rowFilter };
  }

  /** Metadata about one layer: cached like its tiles, never shared across callers when private. */
  function layerHeaders(c: Context, { layer, via }: Readable): void {
    c.header("Cache-Control", tileCacheControl(layer, via));
    if (!isPublicRead(layer, via)) c.header("Vary", "Authorization", { append: true });
  }

  /** The map and the query credentials, echoed into tile URLs so clients keep sending them. */
  const echo = (c: Context, via: CachedMap | undefined) =>
    credentialQuery(new URL(c.req.url), via?.slug);

  const features = deps.features;

  /** The CRS a feature collection offers (OGC API - Features Part 2). */
  const crsList = (layer: CachedLayer) => featureCrs(layer, features?.extraCrs ?? []);

  /**
   * The collection document; a feature collection adds its Features fields
   * and links. For a caller under a row rule there is no spatial or temporal
   * extent: both are computed over every row (D-113), and OGC API Features
   * makes `extent` optional.
   */
  async function collectionDocument(
    layer: CachedLayer,
    rowFilter: RowRule | null,
  ): Promise<Record<string, unknown>> {
    const doc = collection(base, metadataView(layer, rowFilter));
    if (!features || !isFeatureCollection(layer)) return doc;
    const temporal =
      layer.timeAttribute && rowFilter === null ? await features.data.temporalExtent(layer) : null;
    return withFeatures(doc, featureCollectionFields(base, layer, crsList(layer), temporal));
  }

  ogc.get("/", (c) => c.json(landingPage(base)));
  ogc.get("/api", (c) =>
    c.json(openApiDocument(base, { maxLimit: features?.maxLimit }), 200, {
      "Content-Type": MEDIA.openapi,
    }),
  );
  ogc.get("/conformance", (c) => c.json(conformance()));
  ogc.get("/tileMatrixSets", (c) => c.json(tileMatrixSets(base)));
  ogc.get("/tileMatrixSets/:tileMatrixSetId", (c) =>
    c.req.param("tileMatrixSetId") === WEB_MERCATOR_QUAD_ID
      ? c.json(webMercatorQuad())
      : notFound(c),
  );

  ogc.get("/collections", async (c) => {
    const who = await caller(c);
    if (who instanceof Response) return who;
    const snapshot = await deps.catalog.current();
    // A map token or key also sees its map's layers; ?map= is not applied here (D-071).
    // Remote layers are not OGC collections (D-091).
    const listAll = (await deps.listAll?.()) ?? false;
    const layers = [...snapshot.layersBySlug.values()]
      .filter((l) => isOgcCollection(l))
      .flatMap((layer) => {
        const access = layerAccess(who, layer, undefined, snapshot);
        return access.read && isListedFor(who, layer, listAll, snapshot)
          ? [{ layer, rowFilter: access.rowFilter }]
          : [];
      })
      .sort((a, b) => a.layer.slug.localeCompare(b.layer.slug));
    // The list depends on who asks.
    c.header("Cache-Control", "private, no-cache");
    c.header("Vary", "Authorization");
    return c.json({
      links: [{ href: `${base}/collections`, rel: "self", type: MEDIA.json, title: "Collections" }],
      collections: await Promise.all(
        layers.map(({ layer, rowFilter }) => collectionDocument(layer, rowFilter)),
      ),
    });
  });

  ogc.get("/collections/:collectionId", async (c) => {
    const read = await readableLayer(c);
    if (read instanceof Response) return read;
    layerHeaders(c, read);
    return c.json(await collectionDocument(read.layer, read.rowFilter));
  });

  // OGC API - Features (D-087, D-088): the layer is read as for its tiles, and
  // the caller's row rule narrows the features in the same SQL statement.

  /** The readable feature collection, or the response to send. */
  async function featureLayer(
    c: Context,
  ): Promise<(Readable & { features: OgcFeatures }) | Response> {
    const read = await readableLayer(c);
    if (read instanceof Response) return read;
    if (!features || !isFeatureCollection(read.layer)) return notFound(c);
    return { ...read, features };
  }

  /** Cached like the layer's tiles; never shared across callers when private. */
  function featureHeaders(read: Readable, extra: Record<string, string>): Record<string, string> {
    return {
      "Cache-Control": tileCacheControl(read.layer, read.via),
      Vary: "Authorization",
      ...extra,
    };
  }

  const invalid = (c: Context, e: unknown) => {
    if (e instanceof InvalidParameter) {
      return exception(c, 400, "InvalidParameterValue", e.message);
    }
    throw e;
  };

  ogc.get("/collections/:collectionId/items", async (c) => {
    const read = await featureLayer(c);
    if (read instanceof Response) return read;
    const { layer, via, rowFilter } = read;
    const url = new URL(c.req.url);
    // Axis order of the layer's own CRS must be known before parameters are checked.
    if (layer.srid) await read.features.data.knowCrs([layer.srid]);
    let request: ReturnType<typeof itemsRequest>;
    try {
      request = itemsRequest(layer, url.searchParams, {
        crsList: crsList(layer),
        maxLimit: read.features.maxLimit ?? DEFAULT_MAX_LIMIT,
      });
    } catch (e) {
      return invalid(c, e);
    }
    let page: Awaited<ReturnType<OgcFeatures["data"]["features"]>>;
    try {
      page = await read.features.data.features({
        layer,
        rowFilter,
        filters: request.filters,
        ...(request.bbox ? { bbox: request.bbox } : {}),
        limit: request.limit,
        ...(request.cursor ? { cursor: request.cursor } : {}),
        crs: request.crs,
      });
    } catch (e) {
      // An offset past the cap, a cursor that does not fit the layer, or a
      // geometry that PostGIS refuses.
      if (e instanceof ParamError) return exception(c, 400, "InvalidParameterValue", e.message);
      throw e;
    }
    const links = itemsLinks(base, layer, url.searchParams, page, echo(c, via));
    const text = featureCollectionText(page.featuresJson, page.numberReturned, links);
    const etag = weakEtag(text.stable);
    const headers = featureHeaders(read, { ETag: etag, "Content-Crs": `<${request.crsUri}>` });
    if (matches(c.req.header("If-None-Match"), etag)) return c.body(null, 304, headers);
    return c.body(text.body(new Date().toISOString()), 200, {
      ...headers,
      "Content-Type": MEDIA.geojson,
    });
  });

  ogc.get("/collections/:collectionId/items/:featureId", async (c) => {
    const read = await featureLayer(c);
    if (read instanceof Response) return read;
    const { layer, via, rowFilter } = read;
    const url = new URL(c.req.url);
    // Axis order of the layer's own CRS must be known before parameters are checked.
    if (layer.srid) await read.features.data.knowCrs([layer.srid]);
    let request: ReturnType<typeof itemRequest>;
    try {
      request = itemRequest(url.searchParams, { crsList: crsList(layer) });
    } catch (e) {
      return invalid(c, e);
    }
    const featureId = c.req.param("featureId");
    const feature = await read.features.data.feature(layer, rowFilter, featureId, request.crs);
    if (feature === undefined) return notFound(c);
    const body = featureText(
      feature,
      itemLinks(base, layer, featureId, url.searchParams, echo(c, via)),
    );
    const etag = weakEtag(body);
    const headers = featureHeaders(read, { ETag: etag, "Content-Crs": `<${request.crsUri}>` });
    if (matches(c.req.header("If-None-Match"), etag)) return c.body(null, 304, headers);
    return c.body(body, 200, { ...headers, "Content-Type": MEDIA.geojson });
  });

  ogc.get("/collections/:collectionId/queryables", async (c) => {
    const read = await featureLayer(c);
    if (read instanceof Response) return read;
    try {
      metadataRequest(new URL(c.req.url).searchParams);
    } catch (e) {
      return invalid(c, e);
    }
    layerHeaders(c, read);
    return c.json(queryables(base, read.layer), 200, { "Content-Type": MEDIA.schemaJson });
  });

  ogc.get("/collections/:collectionId/tiles", async (c) => {
    const read = await readableLayer(c, "vector");
    if (read instanceof Response) return read;
    layerHeaders(c, read);
    return c.json(tilesetsList(base, read.layer));
  });

  /** Whether the tileset is asked for as TileJSON (`f=tilejson` or Accept), or a 400. */
  function wantsTileJson(c: Context): boolean | Response {
    const f = c.req.query("f");
    if (f === undefined) {
      const accept = c.req.header("Accept");
      return acceptQ(accept, MEDIA.tilejson) > acceptQ(accept, MEDIA.json);
    }
    if (f === "json" || f === "tilejson") return f === "tilejson";
    return exception(c, 400, "InvalidParameterValue", `Unsupported f=${f}; use json or tilejson.`);
  }

  ogc.get("/collections/:collectionId/tiles/:tileMatrixSetId", async (c) => {
    const read = await readableLayer(c, "vector");
    if (read instanceof Response) return read;
    const { via } = read;
    // No bounds computed over every row for a caller under a row rule (D-113).
    const layer = metadataView(read.layer, read.rowFilter);
    if (c.req.param("tileMatrixSetId") !== WEB_MERCATOR_QUAD_ID) return notFound(c);
    const asTileJson = wantsTileJson(c);
    if (asTileJson instanceof Response) return asTileJson;
    layerHeaders(c, read);
    c.header("Vary", "Accept", { append: true });
    if (!asTileJson) return c.json(tileset(base, layer));
    // Only query credentials are echoed: a header credential stays in the header.
    return c.json(tileJson(base, layer, echo(c, via)), 200, {
      "Content-Type": MEDIA.tilejson,
    });
  });

  // OGC API - Styles shape, read-only (D-066).
  ogc.get("/collections/:collectionId/styles", async (c) => {
    const read = await readableLayer(c);
    if (read instanceof Response) return read;
    const { stylesByLayer } = await deps.catalog.current();
    layerHeaders(c, read);
    return c.json(stylesList(base, read.layer, stylesByLayer.get(read.layer.id) ?? []));
  });

  ogc.get("/collections/:collectionId/styles/:styleId", async (c) => {
    const read = await readableLayer(c);
    if (read instanceof Response) return read;
    const { layer, via } = read;
    const f = c.req.query("f");
    if (f !== undefined && f !== "mapbox") {
      return exception(
        c,
        400,
        "InvalidParameterValue",
        `Unsupported f=${f}; styles are offered as mapbox only.`,
      );
    }
    const snapshot = await deps.catalog.current();
    const style = snapshot.stylesByLayer
      .get(layer.id)
      ?.find((s) => s.id === c.req.param("styleId"));
    if (!style) return notFound(c);
    // Only query credentials are echoed into the tile URL, as in TileJSON.
    const query = echo(c, via);
    const map = isMapCollection(layer);
    const tilesUrl = map
      ? mapTilesUrl(base, layer.slug, query)
      : `${base}/collections/${encodeURIComponent(layer.slug)}/tiles/${WEB_MERCATOR_QUAD_ID}/{z}/{y}/{x}${query}`;
    const source = map ? rasterSource(layer, tilesUrl) : undefined;
    const document = assembleStyle({
      name: `${layer.title}: ${style.name}`,
      base: { kind: "none", reason: "not_requested" },
      layers: [
        {
          // No bounds computed over every row for a caller under a row rule (D-113).
          layer: metadataView(layer, read.rowFilter),
          spec: style.spec,
          tilesUrl,
          ...(source ? { source } : {}),
        },
      ],
      assets: styleAssets(snapshot, {
        pubBaseUrl: deps.pubBaseUrl,
        bundledFonts: deps.bundledFonts,
      }),
    });
    layerHeaders(c, read);
    return c.json(document, 200, { "Content-Type": MEDIA.mapboxStyle });
  });

  ogc.get(
    "/collections/:collectionId/tiles/:tileMatrixSetId/:tileMatrix/:tileRow/:tileCol",
    async (c) => {
      const read = await readableLayer(c, "vector");
      if (read instanceof Response) return read;
      const { layer, via, rowFilter } = read;
      if (c.req.param("tileMatrixSetId") !== WEB_MERCATOR_QUAD_ID) return notFound(c);

      const f = c.req.query("f");
      if (f !== undefined && f !== "mvt") {
        return exception(
          c,
          400,
          "InvalidParameterValue",
          `Unsupported f=${f}; tiles are mvt only.`,
        );
      }
      const z = pathInteger(c.req.param("tileMatrix"));
      const y = pathInteger(c.req.param("tileRow"));
      const x = pathInteger(c.req.param("tileCol"));
      // Malformed values are a bad request; well-formed values outside the tile
      // matrix set or the layer's zoom range are 404 (20-057 /req/core/tc-error A
      // allows either for out-of-range values).
      if (z === undefined || y === undefined || x === undefined) {
        return exception(
          c,
          400,
          "InvalidParameterValue",
          "tileMatrix, tileRow and tileCol must be non-negative integers.",
        );
      }
      const zooms = zoomRange(layer);
      const n = 2 ** Math.min(z, MAX_TILE_MATRIX);
      if (z > MAX_TILE_MATRIX || z < zooms.min || z > zooms.max || y >= n || x >= n) {
        return exception(
          c,
          404,
          "NotFound",
          "The tile is outside the tileset's tile matrix set limits.",
        );
      }

      const tile = await deps.tiles.tile(
        layer,
        z,
        x,
        y,
        c.req.header("If-None-Match"),
        c.req.header("Accept-Encoding"),
        // Narrowed by the caller's row rule: live, never the tile cache (D-084).
        rowFilter ?? undefined,
      );
      // Deleted since the catalog last loaded, or published without a build:
      // as unknown as any other layer.
      if (!tile) return notFound(c);
      deps.countTile?.(layer.mode, tile.cache);
      const headers: Record<string, string> = {
        ETag: tile.etag,
        // Cached and published tiles revalidate too, so a refresh or a rebuild is never
        // hidden (D-074, D-079), unless the address names the build (D-242).
        "Cache-Control": builtTileCacheControl(layer, via, tile.build, c.req.query(BUILD_PARAM)),
      };
      // Sent gzipped or not by the request's Accept-Encoding (D-079, D-218).
      headers.Vary = [
        ...(isPublicRead(layer, via) ? [] : ["Authorization"]),
        "Accept-Encoding",
      ].join(", ");
      if (tile.cache) headers["X-Karta-Cache"] = tile.cache;
      if (tile.build) headers["X-Karta-Build"] = tile.build;
      // RFC 9110 §13.1.2: If-None-Match uses the weak comparison.
      if (tile.notModified) return c.body(null, 304, headers);
      // 20-057 /req/core/tc-error B: a tile with no content inside the limits
      // may be answered with 204 (empty tile) or 200 with a blank body.
      if (tile.bytes.byteLength === 0) return c.body(null, 204, headers);
      const sent = tile.contentEncoding
        ? { bytes: tile.bytes, headers: { "Content-Encoding": tile.contentEncoding } }
        : await gzipTile(tile.bytes, tile.etag, c.req.header("Accept-Encoding"));
      // A Node Buffer from pg is ArrayBufferLike-typed; Response takes it as is.
      return c.body(sent.bytes as Uint8Array<ArrayBuffer>, 200, {
        ...headers,
        "Content-Type": MEDIA.mvt,
        ...sent.headers,
      });
    },
  );

  // Map tiles of imagery rasters (OGC API Tiles, D-105): the tileset list,
  // the tileset metadata (or TileJSON) and the tiles, read by range from the
  // build's display tiles (D-079, D-102).
  ogc.get("/collections/:collectionId/map/tiles", async (c) => {
    const read = await readableLayer(c, "map");
    if (read instanceof Response) return read;
    layerHeaders(c, read);
    return c.json(mapTilesetsList(base, read.layer));
  });

  ogc.get("/collections/:collectionId/map/tiles/:tileMatrixSetId", async (c) => {
    const read = await readableLayer(c, "map");
    if (read instanceof Response) return read;
    const { layer, via } = read;
    if (c.req.param("tileMatrixSetId") !== WEB_MERCATOR_QUAD_ID) return notFound(c);
    const asTileJson = wantsTileJson(c);
    if (asTileJson instanceof Response) return asTileJson;
    layerHeaders(c, read);
    c.header("Vary", "Accept", { append: true });
    if (!asTileJson) return c.json(mapTileset(base, layer));
    const tiles = `${mapTilesetUrl(base, layer)}/{z}/{y}/{x}${echo(c, via)}`;
    return c.json(rasterTileJson(layer, tiles), 200, { "Content-Type": MEDIA.tilejson });
  });

  ogc.get(
    "/collections/:collectionId/map/tiles/:tileMatrixSetId/:tileMatrix/:tileRow/:tileCol",
    async (c) => {
      const read = await readableLayer(c, "map");
      if (read instanceof Response) return read;
      const { layer, via } = read;
      if (c.req.param("tileMatrixSetId") !== WEB_MERCATOR_QUAD_ID) return notFound(c);
      const f = c.req.query("f");
      const format = rasterTileFormat(layer);
      if (f !== undefined && f !== format) {
        return exception(
          c,
          400,
          "InvalidParameterValue",
          `Unsupported f=${f}; this layer's map tiles are ${format}.`,
        );
      }
      const z = pathInteger(c.req.param("tileMatrix"));
      const y = pathInteger(c.req.param("tileRow"));
      const x = pathInteger(c.req.param("tileCol"));
      if (z === undefined || y === undefined || x === undefined) {
        return exception(
          c,
          400,
          "InvalidParameterValue",
          "tileMatrix, tileRow and tileCol must be non-negative integers.",
        );
      }
      const zooms = zoomRange(layer);
      const n = 2 ** Math.min(z, MAX_TILE_MATRIX);
      if (z > MAX_TILE_MATRIX || z < zooms.min || z > zooms.max || y >= n || x >= n) {
        return exception(
          c,
          404,
          "NotFound",
          "The tile is outside the tileset's tile matrix set limits.",
        );
      }
      const tile = await deps.rasterTiles?.(layer, z, x, y, c.req.header("If-None-Match"));
      // A tile the build does not hold is 404 (D-079).
      if (!tile) return exception(c, 404, "NotFound", "The tileset has no such tile.");
      deps.countTile?.("raster");
      const answer = rasterTileAnswer(tile, layer, via, c.req.query(BUILD_PARAM));
      if (answer.body === null) return c.body(null, 304, answer.headers);
      return c.body(answer.body as Uint8Array<ArrayBuffer>, 200, answer.headers);
    },
  );

  return ogc;
}

/**
 * Whether the layer is an OGC collection: vector layers and imagery rasters.
 * Remote layers are not (D-091), nor data rasters, whose tiles hold encoded
 * values, not a standard map (D-105).
 */
export function isOgcCollection(layer: CachedLayer): boolean {
  if (layer.sourceType === "remote") return false;
  if (layer.kind === "raster") return rasterServe(layer) === "imagery";
  return true;
}
