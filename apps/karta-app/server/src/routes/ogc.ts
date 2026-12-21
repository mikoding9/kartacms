import type { RowRule } from "@karta/job-types/row-rule";
import { type Context, Hono } from "hono";
import { cors } from "hono/cors";
import { basePath } from "hono/route";
import type { CachedLayer, CachedMap, CatalogSnapshot } from "../catalog/cache.js";
import { conformance, landingPage, tileMatrixSets } from "../ogc/landing.js";
import { MEDIA } from "../ogc/links.js";
import { openApiDocument } from "../ogc/openapi.js";
import {
  collection,
  stylesList,
  tileJson,
  tileset,
  tilesetsList,
  zoomRange,
} from "../ogc/tileset.js";
import { MAX_TILE_MATRIX, WEB_MERCATOR_QUAD_ID, webMercatorQuad } from "../ogc/tms.js";
import { assembleStyle } from "../styles/assemble.js";
import { styleAssets } from "../styles/assets.js";
import {
  canReadLayer,
  isPublicRead,
  layerAccess,
  mapFromQuery,
  tileCacheControl,
} from "../tiles/access.js";
import { credentialQuery } from "../tiles/query.js";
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
      | "permissionsByRole"
    >
  >;
}

export interface OgcDeps {
  catalog: OgcCatalog;
  /** Live or cached by the layer's mode (src/tiles/cached.ts). */
  tiles: TileService;
  tokens: TileTokenService;
  /** Public URL of /ogc, e.g. http://localhost:5173/ogc, no trailing slash. */
  baseUrl: string;
  /** Public URL of /pub, for the sprites and glyphs in styles (D-066). */
  pubBaseUrl: string;
  /** Names of the bundled fonts (D-064). */
  bundledFonts: readonly string[];
}

/** OGC-style exception report (OGC API Common Part 1, /req/core/http-status-codes). */
function exception(c: Context, status: 400 | 401 | 404 | 500, code: string, description: string) {
  return c.json({ code, description }, status);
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
      exposeHeaders: ["ETag", "WWW-Authenticate", "X-Karta-Cache", "X-Karta-Build"],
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

  ogc.onError((e, c) => {
    console.error(e);
    return exception(c, 500, "ServerError", "The server failed to answer the request.");
  });

  /** The caller, or a 401 response for a bad credential. */
  async function caller(c: Context): Promise<TileCaller | Response> {
    const auth = await deps.tokens.authenticate(c.req.raw);
    if (auth.ok) return auth.caller;
    const description =
      auth.error === "expired_token"
        ? "The token has expired."
        : auth.error === "invalid_key"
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
    /** The map named by `?map=` (D-071), if the cache knows it. */
    via: CachedMap | undefined;
    /** The caller's row rule on the layer (D-084); null: the whole layer. */
    rowFilter: RowRule | null;
  }

  /**
   * The layer named in the path, if the caller may read it, directly or
   * through the map named by `?map=`; else a 401 or 404 response.
   */
  async function readableLayer(c: Context): Promise<Readable | Response> {
    const who = await caller(c);
    if (who instanceof Response) return who;
    const layer = await deps.catalog.layerBySlug(c.req.param("collectionId") ?? "");
    const snapshot = await deps.catalog.current();
    const via = mapFromQuery(c.req.query("map"), snapshot.mapsBySlug);
    if (!layer) return notFound(c);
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

  ogc.get("/", (c) => c.json(landingPage(base)));
  ogc.get("/api", (c) => c.json(openApiDocument(base), 200, { "Content-Type": MEDIA.openapi }));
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
    const layers = [...snapshot.layersBySlug.values()]
      .filter((l) => canReadLayer(who, l, undefined, snapshot))
      .sort((a, b) => a.slug.localeCompare(b.slug));
    // The list depends on who asks.
    c.header("Cache-Control", "private, no-cache");
    c.header("Vary", "Authorization");
    return c.json({
      links: [{ href: `${base}/collections`, rel: "self", type: MEDIA.json, title: "Collections" }],
      collections: layers.map((l) => collection(base, l)),
    });
  });

  ogc.get("/collections/:collectionId", async (c) => {
    const read = await readableLayer(c);
    if (read instanceof Response) return read;
    layerHeaders(c, read);
    return c.json(collection(base, read.layer));
  });

  ogc.get("/collections/:collectionId/tiles", async (c) => {
    const read = await readableLayer(c);
    if (read instanceof Response) return read;
    layerHeaders(c, read);
    return c.json(tilesetsList(base, read.layer));
  });

  ogc.get("/collections/:collectionId/tiles/:tileMatrixSetId", async (c) => {
    const read = await readableLayer(c);
    if (read instanceof Response) return read;
    const { layer, via } = read;
    if (c.req.param("tileMatrixSetId") !== WEB_MERCATOR_QUAD_ID) return notFound(c);
    const f = c.req.query("f");
    let asTileJson: boolean;
    if (f === undefined) {
      const accept = c.req.header("Accept");
      asTileJson = acceptQ(accept, MEDIA.tilejson) > acceptQ(accept, MEDIA.json);
    } else if (f === "json" || f === "tilejson") {
      asTileJson = f === "tilejson";
    } else {
      return exception(
        c,
        400,
        "InvalidParameterValue",
        `Unsupported f=${f}; use json or tilejson.`,
      );
    }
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
    const tilesUrl =
      `${base}/collections/${encodeURIComponent(layer.slug)}/tiles/${WEB_MERCATOR_QUAD_ID}/{z}/{y}/{x}` +
      echo(c, via);
    const document = assembleStyle({
      name: `${layer.title}: ${style.name}`,
      base: { kind: "none", reason: "not_requested" },
      layers: [{ layer, spec: style.spec, tilesUrl }],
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
      const read = await readableLayer(c);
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
      const { bytes } = tile;
      const headers: Record<string, string> = {
        ETag: tile.etag,
        // Cached and published tiles revalidate too, so a refresh or a
        // rebuild is never hidden (D-074, D-079).
        "Cache-Control": tileCacheControl(layer, via),
      };
      const vary = isPublicRead(layer, via) ? [] : ["Authorization"];
      // A published tile is sent gzipped or not by the request's Accept-Encoding.
      if (tile.build) vary.push("Accept-Encoding");
      if (vary.length) headers.Vary = vary.join(", ");
      if (tile.cache) headers["X-Karta-Cache"] = tile.cache;
      if (tile.build) headers["X-Karta-Build"] = tile.build;
      // RFC 9110 §13.1.2: If-None-Match uses the weak comparison.
      if (tile.notModified) return c.body(null, 304, headers);
      // 20-057 /req/core/tc-error B: a tile with no content inside the limits
      // may be answered with 204 (empty tile) or 200 with a blank body.
      if (bytes.byteLength === 0) return c.body(null, 204, headers);
      // A Node Buffer from pg is ArrayBufferLike-typed; Response takes it as is.
      return c.body(bytes as Uint8Array<ArrayBuffer>, 200, {
        ...headers,
        "Content-Type": MEDIA.mvt,
        ...(tile.contentEncoding ? { "Content-Encoding": tile.contentEncoding } : {}),
      });
    },
  );

  return ogc;
}
