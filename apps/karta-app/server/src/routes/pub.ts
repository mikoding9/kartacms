import { Hono } from "hono";
import { cors } from "hono/cors";
import type { CatalogSnapshot } from "../catalog/cache.js";
import { startingStyle } from "../registry/starting-styles.js";
import { assembleStyle } from "../styles/assemble.js";
import type { BasemapStyleCache, BaseStyle } from "../styles/types.js";
import { canReadLayer, tileCacheControl } from "../tiles/access.js";
import type { TileTokenService } from "../tiles/types.js";

export interface PubDeps {
  catalog: { listening: boolean; current(): Promise<CatalogSnapshot> };
  tokens: TileTokenService;
  basemapStyles: BasemapStyleCache;
  /** Public URL of /ogc, where the tiles are. */
  ogcBaseUrl: string;
}

/**
 * `/pub`: kartaCMS's own public delivery endpoints (D-053): assembled map
 * styles, sprites, glyphs, the signed-URL redirect and the remote-layer proxy.
 * Like /ogc, it answers from the catalog cache and verifies tokens without a
 * database lookup (D-044).
 */
export function pubRoutes(deps: PubDeps): Hono {
  const pub = new Hono();
  // Read by map clients on other origins; credentials are bearer tokens, never cookies.
  pub.use(
    "*",
    cors({ origin: "*", allowHeaders: ["Authorization"], exposeHeaders: ["WWW-Authenticate"] }),
  );

  // Health check for tiles-only replicas, which do not serve /api. "reconnecting"
  // is not a failure: the catalog's TTL still bounds staleness meanwhile.
  pub.get("/health", (c) =>
    c.json({ status: "ok", catalog: deps.catalog.listening ? "listening" : "reconnecting" }),
  );

  /**
   * The preview style of one layer: its default style over a basemap (D-027,
   * D-028). `?basemap=<id>` picks a basemap, `?basemap=none` leaves it out;
   * by default the default basemap. A basemap that cannot be fetched is left
   * out rather than failing the style (metadata says so).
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
    const spec =
      snapshot.defaultStyles.get(layer.id) ?? startingStyle(layer.geometryType ?? "Geometry");

    const style = assembleStyle({ name: layer.title, base, layers: [{ layer, spec, tilesUrl }] });
    c.header("Cache-Control", tileCacheControl(layer));
    if (layer.visibility !== "public") c.header("Vary", "Authorization");
    return c.json(style);
  });

  return pub;
}
