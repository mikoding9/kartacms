import { createHash } from "node:crypto";
import { Hono } from "hono";
import { cors } from "hono/cors";
import { type BundledGlyphs, isGlyphRange, parseFontStack } from "../assets/glyphs.js";
import type { CatalogSnapshot } from "../catalog/cache.js";
import { startingStyle } from "../registry/starting-styles.js";
import type { Storage } from "../storage/types.js";
import { assembleStyle } from "../styles/assemble.js";
import { styleAssets } from "../styles/assets.js";
import type { BasemapStyleCache, BaseStyle } from "../styles/types.js";
import { canReadLayer, tileCacheControl } from "../tiles/access.js";
import type { TileTokenService } from "../tiles/types.js";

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
  /** Sprite sheets and uploaded glyphs are streamed from storage (D-065). */
  storage: Pick<Storage, "get">;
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
      allowHeaders: ["Authorization", "If-None-Match"],
      exposeHeaders: ["WWW-Authenticate", "ETag"],
    }),
  );

  // Health check for tiles-only replicas, which do not serve /api. "reconnecting"
  // is not a failure: the catalog's TTL still bounds staleness meanwhile.
  pub.get("/health", (c) =>
    c.json({ status: "ok", catalog: deps.catalog.listening ? "listening" : "reconnecting" }),
  );

  /**
   * The preview style of one layer: its default style, or `?style=<id>`, over
   * a basemap (D-027, D-028). `?basemap=<id>` picks a basemap, `?basemap=none`
   * leaves it out; by default the default basemap. A basemap that cannot be
   * fetched is left out rather than failing the style (metadata says so).
   */
  pub.get("/layers/:slug/style.json", async (c) => {
    const auth = await deps.tokens.authenticate(c.req.raw);
    if (!auth.ok) {
      c.header("WWW-Authenticate", `Bearer error="invalid_token"`);
      return c.json({ error: auth.error }, 401);
    }
    const snapshot = await deps.catalog.current();
    const layer = snapshot.layersBySlug.get(c.req.param("slug"));
    // Unknown and unreadable look the same, so private layers do not leak.
    if (!layer || !canReadLayer(auth.caller, layer)) return c.json({ error: "not_found" }, 404);

    const styleId = c.req.query("style");
    let spec = snapshot.defaultStyles.get(layer.id);
    if (styleId !== undefined) {
      spec = snapshot.stylesByLayer.get(layer.id)?.find((s) => s.id === styleId)?.spec;
      if (!spec) return c.json({ error: "style_not_found" }, 404);
    }
    spec ??= startingStyle(layer.geometryType ?? "Geometry");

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

    let base: BaseStyle = { kind: "none", reason: "not_requested" };
    if (basemap?.type === "raster_tiles") base = { kind: "raster", basemap };
    if (basemap?.type === "vector_style") {
      const remote = await deps.basemapStyles.get(basemap.url);
      base = remote
        ? { kind: "vector", basemap, style: remote.style, styleUrl: remote.styleUrl }
        : { kind: "none", reason: "unavailable" };
    }

    // A token that came in the query string goes into the tile URL, so the map
    // client keeps sending it; a header token is the client's to add (D-044).
    const token = c.req.query("token");
    const tilesUrl =
      `${deps.ogcBaseUrl}/collections/${encodeURIComponent(layer.slug)}/tiles/WebMercatorQuad/{z}/{y}/{x}` +
      (token ? `?token=${encodeURIComponent(token)}` : "");

    const style = assembleStyle({
      name: layer.title,
      base,
      layers: [{ layer, spec, tilesUrl }],
      assets: styleAssets(snapshot, { pubBaseUrl, bundledFonts: deps.glyphs.fonts }),
    });
    const body = JSON.stringify(style);
    // A style edit changes the document, not the layer revision (D-062): clients
    // revalidate, and the ETag keeps that cheap.
    const etag = `"${createHash("sha256").update(body).digest("base64url")}"`;
    c.header("Cache-Control", tileCacheControl(layer));
    c.header("ETag", etag);
    if (layer.visibility !== "public") c.header("Vary", "Authorization");
    if (matches(c.req.header("If-None-Match"), etag)) return c.body(null, 304);
    return c.body(body, 200, { "Content-Type": "application/json" });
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
