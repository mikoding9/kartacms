import { createHash } from "node:crypto";
import { type Context, Hono } from "hono";
import { cors } from "hono/cors";
import { type BundledGlyphs, isGlyphRange, parseFontStack } from "../assets/glyphs.js";
import type { CachedLayer, CatalogSnapshot } from "../catalog/cache.js";
import { rasterTileJson } from "../ogc/tileset.js";
import { groupDocument, PUB_GROUP } from "../openapi/groups.js";
import type { RouteDoc } from "../openapi/types.js";
import { type LayerStyleSpec, startingStyleFor } from "../registry/starting-styles.js";
import type { RemoteProxy } from "../remote/proxy.js";
import { parseTile } from "../remote/upstream.js";
import type { Storage } from "../storage/types.js";
import { assembleStyle, ourLayerId } from "../styles/assemble.js";
import { styleAssets } from "../styles/assets.js";
import { rasterSource, rasterTilesUrl } from "../styles/raster.js";
import { isRemote, proxyTilesUrl, remoteSource } from "../styles/remote.js";
import type { Basemap, BasemapStyleCache, BaseStyle, StyledLayer } from "../styles/types.js";
import {
  canReadLayer,
  canReadMap,
  isPublicRead,
  layerAccess,
  mapFromQuery,
  tileCacheControl,
} from "../tiles/access.js";
import type { RasterTileReader } from "../tiles/pmtiles.js";
import { credentialQuery } from "../tiles/query.js";
import { rasterServe, rasterTileAnswer } from "../tiles/raster.js";
import type { TileAuthResult, TileCaller, TileTokenService } from "../tiles/types.js";

export interface PubDeps {
  catalog: { listening: boolean; current(): Promise<CatalogSnapshot> };
  tokens: TileTokenService;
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

/**
 * A map layer's style: the chosen one, else the layer's default, else the
 * starting style for its geometry type (a style missing from the cache, as
 * the layer preview does).
 */
function layerSpec(
  snapshot: CatalogSnapshot,
  layer: CachedLayer,
  styleId: string | null,
): LayerStyleSpec {
  const chosen =
    styleId !== null
      ? snapshot.stylesByLayer.get(layer.id)?.find((s) => s.id === styleId)?.spec
      : undefined;
  return chosen ?? snapshot.defaultStyles.get(layer.id) ?? startingStyleFor(layer);
}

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

  /** The base document for a basemap; one that cannot be fetched is left out. */
  async function baseStyle(basemap: Basemap | undefined): Promise<BaseStyle> {
    if (basemap?.type === "raster_tiles") return { kind: "raster", basemap };
    if (basemap?.type === "vector_style") {
      const remote = await deps.basemapStyles.get(basemap.url);
      return remote
        ? { kind: "vector", basemap, style: remote.style, styleUrl: remote.styleUrl }
        : { kind: "none", reason: "unavailable" };
    }
    return { kind: "none", reason: "not_requested" };
  }

  /**
   * A layer's tile URL. `query` names the map the tiles are read through
   * (D-071) and repeats credentials that came in the query string, so the map
   * client keeps sending them; a header credential is the client's to add (D-044).
   */
  function tilesUrl(layer: CachedLayer, query: string): string {
    return `${deps.ogcBaseUrl}/collections/${encodeURIComponent(layer.slug)}/tiles/WebMercatorQuad/{z}/{y}/{x}${query}`;
  }

  /**
   * A layer to draw: kartaCMS's tiles on /ogc, an uploaded raster's tiles
   * (imagery on /ogc, data on /pub, D-105), or a remote layer's source,
   * proxied through /pub or the remote address itself (D-095).
   */
  function styled(
    layer: CachedLayer,
    query: string,
  ): Pick<StyledLayer, "layer" | "tilesUrl" | "source"> {
    const raster = rasterTilesUrl(layer, { ogcBaseUrl: deps.ogcBaseUrl, pubBaseUrl }, query);
    const source = raster ? rasterSource(layer, raster) : undefined;
    if (raster && source) return { layer, tilesUrl: raster, source };
    const url = tilesUrl(layer, query);
    if (!isRemote(layer)) return { layer, tilesUrl: url };
    return {
      layer,
      tilesUrl: url,
      source: remoteSource(layer, proxyTilesUrl(pubBaseUrl, layer.slug, query)),
    };
  }

  /** The caller, or a 401 response for a bad token or key. */
  async function caller(c: Context): Promise<TileCaller | Response> {
    const auth: TileAuthResult = await deps.tokens.authenticate(c.req.raw);
    if (auth.ok) return auth.caller;
    c.header("WWW-Authenticate", `Bearer error="invalid_token"`);
    return c.json({ error: auth.error }, 401);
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
    c.json({ status: "ok", catalog: deps.catalog.listening ? "listening" : "reconnecting" }),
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
    const via = mapFromQuery(c.req.query("map"), snapshot.mapsBySlug);
    // Unknown and unreadable look the same, so private layers do not leak.
    if (!layer || !canReadLayer(who, layer, via, snapshot)) {
      return c.json({ error: "not_found" }, 404);
    }

    const styleId = c.req.query("style");
    let spec = snapshot.defaultStyles.get(layer.id);
    if (styleId !== undefined) {
      spec = snapshot.stylesByLayer.get(layer.id)?.find((s) => s.id === styleId)?.spec;
      if (!spec) return c.json({ error: "style_not_found" }, 404);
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
      return c.json({ error: "unknown_basemap" }, 400);
    }

    const style = assembleStyle({
      name: layer.title,
      base: await baseStyle(basemap),
      layers: [{ ...styled(layer, credentialQuery(new URL(c.req.url), via?.slug)), spec }],
      assets: styleAssets(snapshot, { pubBaseUrl, bundledFonts: deps.glyphs.fonts }),
    });
    // A style edit changes the document, not the layer revision (D-062): clients
    // revalidate, and the ETag keeps that cheap.
    c.header("Cache-Control", tileCacheControl(layer, via));
    if (!isPublicRead(layer, via)) c.header("Vary", "Authorization");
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
    if (!map || !canReadMap(who, map)) return c.json({ error: "not_found" }, 404);

    const requested = c.req.query("basemap");
    const instanceDefault = snapshot.basemaps.find((b) => b.isDefault);
    let basemap: Basemap | undefined;
    if (requested === "none") basemap = undefined;
    else if (requested) {
      basemap = snapshot.basemaps.find((b) => b.id === requested);
      if (!basemap) return c.json({ error: "unknown_basemap" }, 400);
    } else if (!map.noBasemap) {
      // A chosen basemap deleted since the snapshot falls back as the FK will.
      basemap =
        (map.basemapId ? snapshot.basemaps.find((b) => b.id === map.basemapId) : undefined) ??
        instanceDefault;
    }

    const query = credentialQuery(new URL(c.req.url), map.slug);
    const layers: StyledLayer[] = [];
    for (const ml of map.layers) {
      const layer = snapshot.layersById.get(ml.layerId);
      // Not served (gone) or not readable by this caller: left out. Raster
      // and remote layers are drawn like the others, in the map's order (D-095).
      if (!layer || !canReadLayer(who, layer, map, snapshot)) continue;
      layers.push({
        ...styled(layer, query),
        spec: layerSpec(snapshot, layer, ml.styleId),
        visible: ml.visible,
        opacity: ml.opacity,
      });
    }

    const style = assembleStyle({
      name: map.title,
      base: await baseStyle(basemap),
      layers,
      assets: styleAssets(snapshot, { pubBaseUrl, bundledFonts: deps.glyphs.fonts }),
      view: map.view,
      metadata: {
        "karta:map": map.id,
        "karta:mapSlug": map.slug,
        "karta:description": map.description,
        "karta:visibility": map.visibility,
        // For a viewer's layer switcher: which style layers make up each map layer.
        "karta:layers": layers.map(({ layer, spec, visible, opacity }) => ({
          layerId: layer.id,
          slug: layer.slug,
          title: layer.title,
          styleLayerIds: spec.layers.map((l) => ourLayerId(layer.slug, l.id)),
          visible,
          opacity,
        })),
      },
    });
    // A public map's style is the same for everyone who may read it (D-071).
    if (map.visibility === "public") c.header("Cache-Control", "public, no-cache");
    else {
      c.header("Cache-Control", "private, no-cache");
      c.header("Vary", "Authorization");
    }
    return styleResponse(c, style);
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
    const via = mapFromQuery(c.req.query("map"), snapshot.mapsBySlug);
    if (!layer || rasterServe(layer) !== "dem" || !canReadLayer(who, layer, via, snapshot)) {
      return c.json({ error: "not_found" }, 404);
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
    const via = mapFromQuery(c.req.query("map"), snapshot.mapsBySlug);
    const tile = parseTile(c.req.param("z"), c.req.param("x"), c.req.param("y"));
    if (layer && rasterServe(layer) === "dem") {
      // Layer-level access only: row rules never apply to rasters (D-105).
      const access = layerAccess(who, layer, via, snapshot);
      if (!tile || !access.read || access.rowFilter !== null || !deps.rasterTiles) {
        return c.json({ error: "not_found" }, 404);
      }
      const found = await deps.rasterTiles(
        layer,
        tile.z,
        tile.x,
        tile.y,
        c.req.header("If-None-Match"),
      );
      // Above the build's maximum zoom, or a tile it does not hold (D-079).
      if (!found) return c.json({ error: "not_found" }, 404);
      const answer = rasterTileAnswer(found, layer, via);
      if (answer.body === null) return c.body(null, 304, answer.headers);
      return c.body(answer.body as Uint8Array<ArrayBuffer>, 200, answer.headers);
    }
    const remote = layer?.sourceType === "remote" ? layer.remote : undefined;
    // Row rules do not apply to remote layers (D-096): one would deny.
    const access = layer ? layerAccess(who, layer, via, snapshot) : undefined;
    if (
      !deps.remoteProxy ||
      !layer ||
      !remote?.proxy ||
      !tile ||
      !access?.read ||
      access.rowFilter !== null ||
      tile.z < Math.max(layer.minZoom, remote.options.minZoom ?? 0) ||
      tile.z > Math.min(layer.maxZoom, remote.options.maxZoom ?? Number.POSITIVE_INFINITY)
    ) {
      return c.json({ error: "not_found" }, 404);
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
    const via = mapFromQuery(c.req.query("map"), snapshot.mapsBySlug);
    // Unknown, unreadable and not published look the same, as for tiles. The
    // file is read whole: a row rule cannot apply to it, so it denies (D-043).
    const access = layer ? layerAccess(who, layer, via, snapshot) : undefined;
    if (
      !layer ||
      !access?.read ||
      access.rowFilter !== null ||
      layer.mode !== "published" ||
      layer.build?.format !== "pmtiles"
    ) {
      return c.json({ error: "not_found" }, 404);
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
    if (!contentType || !/^\d{1,10}$/.test(revision)) return c.json({ error: "not_found" }, 404);
    const snapshot = await deps.catalog.current();
    const set = snapshot.spriteSets.find((s) => s.slug === c.req.param("slug"));
    if (!set) return c.json({ error: "not_found" }, 404);

    const object = await deps.storage.get(under(set.storagePrefix, c.req.param("file")));
    if (!object) return c.json({ error: "not_found" }, 404);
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
    if (fonts.length === 0 || fonts.length > 20) return c.json({ error: "not_found" }, 404);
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
    return c.json({ error: "not_found" }, 404);
  });

  return pub;
}

/** OpenAPI descriptions of this file's routes (D-109); see src/openapi/types.ts. */
export const pubDocs: RouteDoc[] = [];
