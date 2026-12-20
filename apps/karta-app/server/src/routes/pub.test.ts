import type { StyleSpecification } from "@maplibre/maplibre-gl-style-spec";
import { describe, expect, it } from "vitest";
import type { CachedLayer, CatalogSnapshot } from "../catalog/cache.js";
import type { Basemap } from "../styles/types.js";
import { createTileTokenService } from "../tiles/token.js";
import { pubRoutes } from "./pub.js";

const OGC = "http://maps.example/ogc";
const tokens = createTileTokenService({ secret: "t".repeat(40), ttlSeconds: 300 });

const layer = (slug: string, visibility: "public" | "private"): CachedLayer =>
  ({
    id: `id-${slug}`,
    slug,
    title: slug.toUpperCase(),
    visibility,
    geometryType: "Point",
    minZoom: 0,
    maxZoom: 22,
    extent: [10, 50, 11, 51],
    attribution: null,
  }) as CachedLayer;

const liberty: Basemap = {
  id: "b-liberty",
  name: "Liberty",
  type: "vector_style",
  url: "https://tiles.example/styles/liberty",
  attribution: null,
  isDefault: true,
};
const osm: Basemap = {
  id: "b-raster",
  name: "Raster",
  type: "raster_tiles",
  url: "https://tile.example/{z}/{x}/{y}.png",
  attribution: "© example",
  isDefault: false,
};

const remoteStyle = {
  version: 8,
  glyphs: "https://tiles.example/fonts/{fontstack}/{range}.pbf",
  sources: { base: { type: "vector", url: "https://tiles.example/planet" } },
  layers: [{ id: "background", type: "background", paint: { "background-color": "#fff" } }],
} as StyleSpecification;

function app(options: { basemapUp?: boolean } = {}) {
  const layers = [layer("parks", "public"), layer("secret", "private")];
  const snapshot: CatalogSnapshot = {
    layersById: new Map(layers.map((l) => [l.id, l])),
    layersBySlug: new Map(layers.map((l) => [l.slug, l])),
    defaultStyles: new Map([
      ["id-parks", { layers: [{ id: "dot", type: "circle", paint: { "circle-color": "#f00" } }] }],
    ]),
    basemaps: [liberty, osm],
  };
  const fetched: string[] = [];
  const routes = pubRoutes({
    catalog: { listening: true, current: async () => snapshot },
    tokens,
    basemapStyles: {
      get: async (url) => {
        fetched.push(url);
        return options.basemapUp === false
          ? undefined
          : { style: structuredClone(remoteStyle), styleUrl: url };
      },
    },
    ogcBaseUrl: OGC,
  });
  return { routes, fetched };
}

const getStyle = async (routes: ReturnType<typeof pubRoutes>, path: string, init?: RequestInit) => {
  const res = await routes.request(path, init);
  return { res, style: res.ok ? ((await res.json()) as StyleSpecification) : undefined };
};

describe("/pub/layers/:slug/style.json", () => {
  it("puts the layer's default style over the default basemap", async () => {
    const { routes, fetched } = app();
    const { res, style } = await getStyle(routes, "/layers/parks/style.json");
    expect(res.status).toBe(200);
    expect(fetched).toEqual([liberty.url]);
    expect(style?.layers.map((l) => l.id)).toEqual(["background", "karta:parks:dot"]);
    expect(style?.sources["karta:parks"]).toMatchObject({
      type: "vector",
      tiles: [`${OGC}/collections/parks/tiles/WebMercatorQuad/{z}/{y}/{x}`],
    });
    expect(style?.glyphs).toBe(remoteStyle.glyphs);
    expect(res.headers.get("cache-control")).toBe("public, no-cache");
    expect(res.headers.get("access-control-allow-origin")).toBe("*");
  });

  it("uses another basemap on request, or none", async () => {
    const { routes, fetched } = app();
    const raster = await getStyle(routes, `/layers/parks/style.json?basemap=${osm.id}`);
    expect(raster.style?.layers[0]).toMatchObject({ type: "raster" });
    const none = await getStyle(routes, "/layers/parks/style.json?basemap=none");
    expect(none.style?.layers.map((l) => l.id)).toEqual(["karta:parks:dot"]);
    expect(fetched).toEqual([]);
    expect((await routes.request("/layers/parks/style.json?basemap=nope")).status).toBe(400);
  });

  it("still serves the layer when the basemap cannot be fetched", async () => {
    const { routes } = app({ basemapUp: false });
    const { res, style } = await getStyle(routes, "/layers/parks/style.json");
    expect(res.status).toBe(200);
    expect(style?.layers.map((l) => l.id)).toEqual(["karta:parks:dot"]);
    expect(style?.metadata).toMatchObject({ "karta:basemapStatus": "unavailable" });
  });

  it("falls back to the starting style when a layer has no valid default", async () => {
    const { routes } = app();
    const token = (await tokens.issue({ sub: "u", role: "r", admin: true })).token;
    const { style } = await getStyle(
      routes,
      `/layers/secret/style.json?basemap=none&token=${token}`,
    );
    expect(style?.layers.map((l) => l.type)).toEqual(["circle"]);
  });

  it("hides private layers: 404 without access, 401 for a bad token", async () => {
    const { routes } = app();
    expect((await routes.request("/layers/secret/style.json")).status).toBe(404);
    expect((await routes.request("/layers/missing/style.json")).status).toBe(404);
    const editor = (await tokens.issue({ sub: "u", role: "r", admin: false })).token;
    expect((await routes.request(`/layers/secret/style.json?token=${editor}`)).status).toBe(404);
    const bad = await routes.request("/layers/parks/style.json?token=nope");
    expect(bad.status).toBe(401);
    expect(bad.headers.get("www-authenticate")).toContain("invalid_token");
  });

  it("carries a query token into the tile URL, but never a header token", async () => {
    const { routes } = app();
    const token = (await tokens.issue({ sub: "u", role: "r", admin: true })).token;
    const viaQuery = await getStyle(routes, `/layers/secret/style.json?token=${token}`);
    expect(viaQuery.style?.sources["karta:secret"]).toMatchObject({
      tiles: [`${OGC}/collections/secret/tiles/WebMercatorQuad/{z}/{y}/{x}?token=${token}`],
    });
    expect(viaQuery.res.headers.get("cache-control")).toBe("private, no-cache");
    expect(viaQuery.res.headers.get("vary")).toBe("Authorization");
    const viaHeader = await getStyle(routes, "/layers/secret/style.json", {
      headers: { authorization: `Bearer ${token}` },
    });
    expect(JSON.stringify(viaHeader.style)).not.toContain(token);
  });
});
