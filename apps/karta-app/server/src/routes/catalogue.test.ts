import { Hono } from "hono";
import { beforeEach, describe, expect, it } from "vitest";
import type { AuthEnv } from "../auth/guard.js";
import type { CatalogueItem, CatalogueLayerRow, CatalogueQuery } from "../catalogue/service.js";
import { CATALOGUE_DEFAULT, type CatalogueSetting } from "../catalogue/settings.js";
import type { ThumbnailService } from "../catalogue/thumbnails.js";
import { checkThumbnail } from "../catalogue/thumbnails.js";
import { ApiError } from "../errors.js";
import { testUser } from "../testing/as-user.js";
import { expectDocumented } from "../testing/openapi.js";
import { objectStore } from "../testing/pub.js";
import { catalogueRoutes } from "./catalogue.js";
import { settingsRoutes } from "./settings.js";
import { thumbnailRoutes } from "./thumbnails.js";

// biome-ignore lint/suspicious/noExplicitAny: response bodies are checked field by field.
const json = async (res: Response): Promise<any> => res.json();

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
const LOGO = "6f1c2c1e-6b8a-4c55-9d2e-1f8a3b5c7d91.png";
const THUMB = "6f1c2c1e-6b8a-4c55-9d2e-1f8a3b5c7d90";

const TREES: CatalogueLayerRow = {
  slug: "trees",
  title: "Trees",
  description: "Street trees",
  keywords: ["Nature"],
  contact: "gis@example.test",
  attribution: "City",
  licence: "CC-BY-4.0",
  kind: "vector",
  geometryType: "Point",
  sourceType: "postgis_table",
  extent: [10, 50, 11, 51],
  minZoom: 0,
  maxZoom: 22,
  updatedAt: "2026-12-01T00:00:00.000Z",
  thumbnailId: THUMB,
  attributes: [{ name: "species", type: "text", label: "Species", description: null }],
  hasFeatures: true,
  tileEncoding: null,
  maps: [{ slug: "city", title: "City" }],
};

const CITY: CatalogueItem = {
  id: "0b7e0c1e-3c54-4b0e-8f0e-0f5d3a1b2c3d",
  type: "map",
  slug: "city",
  title: "City",
  description: null,
  keywords: [],
  updatedAt: "2026-12-01T00:00:00.000Z",
  thumbnailUrl: null,
  url: "/m/city",
};
/** A listed one and one that is not public. */
const FEATURED = [
  { type: "map" as const, id: CITY.id },
  { type: "layer" as const, id: "0b7e0c1e-3c54-4b0e-8f0e-0f5d3a1b2c3e" },
];

let setting: CatalogueSetting;
const searched: CatalogueQuery[] = [];

function pub() {
  const app = new Hono();
  app.route(
    "/pub",
    catalogueRoutes({
      settings: { catalogue: async () => setting },
      catalogue: {
        async search(query) {
          searched.push(query);
          return {
            total: 1,
            items: [CITY],
            keywords: [{ keyword: "Nature", count: 1 }],
            counts: { maps: 1, layers: 0 },
          };
        },
        featured: async (refs) => refs.flatMap(({ id }) => (id === CITY.id ? [CITY] : [])),
        layer: async (slug) => (slug === "trees" ? TREES : undefined),
        thumbnailType: async (id) => (id === THUMB ? "image/png" : undefined),
      },
      storage: objectStore(
        new Map([
          [`thumbnails/${THUMB}`, "png-bytes"],
          [`catalogue/${LOGO}`, "logo-bytes"],
        ]),
      ),
      ogcBaseUrl: "https://maps.example.test/ogc",
      pubBaseUrl: "https://maps.example.test/pub",
    }),
  );
  return app;
}

beforeEach(() => {
  setting = { ...CATALOGUE_DEFAULT, enabled: true, intro: "Our data" };
  searched.length = 0;
});

describe("GET /pub/catalogue (D-122)", () => {
  it("serves only the pictures its look shows, while on (D-199)", async () => {
    const get = () => pub().request(`/pub/catalogue/images/${LOGO}`);
    expect((await get()).status).toBe(404);
    setting = { ...setting, logo: LOGO };
    const res = await get();
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("image/png");
    expect(res.headers.get("cache-control")).toContain("immutable");
    expect(await res.text()).toBe("logo-bytes");
    const list = await json(await pub().request("/pub/catalogue"));
    expect(list.look.logoUrl).toBe(`/pub/catalogue/images/${LOGO}`);
    setting = { ...setting, enabled: false };
    expect((await json(await get())).error).toBe("catalogue_off");
  });

  it("has the About text, links and featured items, but not on a search (D-200)", async () => {
    const link = { label: "Contact", url: "mailto:gis@example.test" };
    setting = { ...setting, about: "**Ours**", featured: FEATURED, headerLinks: [link] };
    const front = await json(await pub().request("/pub/catalogue?sort=title&q="));
    expectDocumented("searchCatalogue", 200, front);
    const { id: _, ...city } = CITY;
    expect(front).toMatchObject({ about: "**Ours**", featured: [city], items: [city] });
    expect(front.look).toMatchObject({ headerLinks: [link], footerLinks: [], signIn: true });
    expect(JSON.stringify(front)).not.toContain(CITY.id);
    for (const search of ["q=park", "type=map", "keyword=x", "offset=24"]) {
      const body = await json(await pub().request(`/pub/catalogue?${search}`));
      expectDocumented("searchCatalogue", 200, body);
      expect(body).toMatchObject({ about: null, featured: [], total: 1 });
    }
  });

  it("answers 404 catalogue_off while off, before reading the query", async () => {
    setting = { ...setting, enabled: false };
    for (const path of [
      "/pub/catalogue",
      "/pub/catalogue?limit=0",
      "/pub/catalogue/layers/trees",
    ]) {
      const res = await pub().request(path);
      expect(res.status).toBe(404);
      expect((await json(res)).error).toBe("catalogue_off");
    }
    expect(searched).toEqual([]);
  });

  it("passes the parsed query and answers the documented shape", async () => {
    const res = await pub().request(
      "/pub/catalogue?q=park&type=layer&keyword=Nature&sort=title&limit=48&offset=10",
    );
    expect(res.status).toBe(200);
    const body = await json(res);
    expectDocumented("searchCatalogue", 200, body);
    expect(body).toMatchObject({ title: "Explore", intro: "Our data", total: 1 });
    expect(searched).toEqual([
      { q: "park", type: "layer", keyword: "Nature", sort: "title", limit: 48, offset: 10 },
    ]);
    // Empty parameters count as absent.
    await pub().request("/pub/catalogue?q=&type=");
    expect(searched[1]).toEqual({});
  });

  it("refuses an invalid query with invalid_query", async () => {
    for (const query of [
      "limit=0",
      "limit=49",
      "limit=x",
      "offset=-1",
      "type=style",
      "sort=newest",
      `q=${"a".repeat(201)}`,
      "q=%00",
      "keyword=a%00",
      "other=1",
    ]) {
      const res = await pub().request(`/pub/catalogue?${query}`);
      expect(res.status, query).toBe(400);
      expect((await json(res)).error).toBe("invalid_query");
    }
    expect(searched).toEqual([]);
  });
});

describe("GET /pub/catalogue/layers/:slug", () => {
  it("answers a listed layer with its links and maps", async () => {
    const res = await pub().request("/pub/catalogue/layers/trees");
    expect(res.status).toBe(200);
    const body = await json(res);
    expectDocumented("getCatalogueLayer", 200, body);
    expect(body.layer).toMatchObject({ slug: "trees", thumbnailUrl: `/pub/thumbnails/${THUMB}` });
    expect(body.layer).not.toHaveProperty("thumbnailId");
    expect(body.links.map((l: { rel: string }) => l.rel)).toEqual([
      "style",
      "tilejson",
      "ogc-collection",
      "ogc-tiles",
      "ogc-items",
    ]);
    expect(body.maps).toEqual([{ slug: "city", title: "City", url: "/m/city" }]);
  });

  it("answers layer_not_found for a private or unknown layer", async () => {
    const res = await pub().request("/pub/catalogue/layers/secret");
    expect(res.status).toBe(404);
    expect((await json(res)).error).toBe("layer_not_found");
  });
});

describe("GET /pub/thumbnails/:id (D-123)", () => {
  it("streams a public item's thumbnail, immutable, whatever the setting", async () => {
    setting = { ...setting, enabled: false };
    const res = await pub().request(`/pub/thumbnails/${THUMB}`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("image/png");
    expect(res.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(await res.text()).toBe("png-bytes");
  });

  it("answers 404 when no public item points at it", async () => {
    const res = await pub().request("/pub/thumbnails/00000000-0000-4000-8000-000000000000");
    expect(res.status).toBe(404);
    expect((await json(res)).error).toBe("thumbnail_not_found");
  });
});

describe("/api/settings/catalogue (D-122)", () => {
  function api(isAdmin = true) {
    let stored: CatalogueSetting = CATALOGUE_DEFAULT;
    const objects = new Map<string, Uint8Array>();
    const changes: unknown[] = [];
    const app = new Hono<AuthEnv>();
    app.use("*", async (c, next) => {
      c.set("user", testUser({ id: "u1", role: isAdmin ? "admin" : "viewer" }));
      await next();
    });
    app.route(
      "/api",
      settingsRoutes({
        settings: {
          catalogue: async () => stored,
          async updateCatalogue(change) {
            changes.push(change);
            stored = { ...stored, ...change } as CatalogueSetting;
            return stored;
          },
        },
        catalogue: {
          publicCounts: async () => ({ maps: 2, layers: 3 }),
          featured: async (refs) => refs.flatMap(({ id }) => (id === CITY.id ? [CITY] : [])),
          search: async ({ q }) => ({
            total: 1,
            items: q === "nothing" ? [] : [CITY],
            keywords: [],
            counts: { maps: 0, layers: 0 },
          }),
        },
        storage: {
          async put(key, body) {
            objects.set(key, body as Uint8Array);
            return { etag: "e" };
          },
          head: async (key) => (objects.has(key) ? { size: 1, etag: "e" } : null),
          get: async (key) => objectStore(new Map([[key, String(objects.get(key))]])).get(key),
        },
      }),
    );
    const call = (method: string, body?: unknown) =>
      app.request("/api/settings/catalogue", {
        method,
        headers: { "content-type": "application/json" },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    const send = (use: string, body: Uint8Array<ArrayBuffer>, type = "image/png") =>
      app.request(`/api/settings/catalogue/images/${use}`, {
        method: "POST",
        headers: { "content-type": type },
        body,
      });
    return { app, call, changes, send };
  }

  it("reads and changes the setting with the counts", async () => {
    const { call, changes } = api();
    const read = await call("GET");
    const before = await json(read);
    expectDocumented("getCatalogueSettings", 200, before);
    expect(before).toEqual({
      catalogue: CATALOGUE_DEFAULT,
      publicCounts: { maps: 2, layers: 3 },
      featured: [],
    });
    const res = await call("PATCH", { enabled: true, title: "  Open data ", intro: "   " });
    const after = await json(res);
    expectDocumented("updateCatalogueSettings", 200, after);
    expect(after.catalogue).toEqual({
      ...CATALOGUE_DEFAULT,
      enabled: true,
      title: "Open data",
      intro: null,
    });
    expect(changes).toEqual([{ enabled: true, title: "Open data", intro: null }]);
  });

  it("takes pictures, checked by their bytes, and names them in the setting (D-199)", async () => {
    const { app, call, changes, send } = api();
    const sent = await send("logo", PNG);
    expect(sent.status).toBe(201);
    const body = await json(sent);
    expectDocumented("addCatalogueLogo", 201, body);
    expect(body.image).toMatch(/^[0-9a-f-]{36}\.png$/);
    expect(changes).toEqual([]);

    const set = await call("PATCH", { logo: body.image, accent: "#FFEE00", heroShade: 70 });
    expect((await json(set)).catalogue).toMatchObject({ logo: body.image, accent: "#ffee00" });
    const image = await app.request(`/api/settings/catalogue/images/${body.image}`);
    expect(image.status).toBe(200);
    expect(image.headers.get("content-type")).toBe("image/png");

    const gone = await call("PATCH", { heroImage: LOGO });
    expect(gone.status).toBe(422);
    expect((await json(gone)).error).toBe("image_not_found");

    // Not what it says it is, and an SVG, which can hold scripts.
    for (const [bytes, type] of [
      [new Uint8Array([1, 2, 3]), "image/png"],
      [PNG, "image/webp"],
      [new TextEncoder().encode("<svg/>"), "image/svg+xml"],
    ] as const) {
      const res = await send("hero", bytes, type);
      expect(res.status).toBe(400);
      expect((await json(res)).error).toBe("invalid_image");
    }
    const large = new Uint8Array(600 * 1024);
    large.set(PNG);
    expect((await send("logo", large)).status).toBe(413);
    expect((await send("hero", large)).status).toBe(201);
    expect((await api(false).send("logo", PNG)).status).toBe(403);
  });

  it("takes the About text, links and featured items (D-200)", async () => {
    const { app, call } = api();
    const change = {
      about: "# Hello",
      featured: FEATURED,
      headerLinks: [{ label: " Home ", url: " https://city.example/a " }],
      footerLinks: [{ label: "Mail", url: "mailto:gis@example.test" }],
      signIn: false,
    };
    const res = await call("PATCH", change);
    expect(res.status).toBe(200);
    const body = await json(res);
    expectDocumented("updateCatalogueSettings", 200, body);
    expect(body.catalogue).toMatchObject({
      ...change,
      headerLinks: [{ label: "Home", url: "https://city.example/a" }],
    });
    // The private one stays in the setting, and isn't shown.
    expect(body.featured).toEqual([CITY]);

    const items = await app.request("/api/settings/catalogue/items?q=city");
    const found = await json(items);
    expectDocumented("previewCatalogueItems", 200, found);
    expect(found.items).toEqual([CITY]);
    const none = await app.request("/api/settings/catalogue/items?q=nothing");
    expect((await json(none)).items).toEqual([]);
    expect((await app.request("/api/settings/catalogue/items?limit=1")).status).toBe(400);
  });

  it("refuses addresses that aren't web or mail ones", async () => {
    const { call } = api();
    for (const url of [
      "javascript:alert(1)",
      "JavaScript://example.org/%0Aalert(1)",
      " javascript:alert(1)",
      "data:text/html,x",
      "//evil.example",
      "/admin",
      "city.example",
      "https:city.example",
      "https://",
      "https://a b",
      "mailto:",
    ]) {
      const res = await call("PATCH", { footerLinks: [{ label: "x", url }] });
      expect(res.status, url).toBe(400);
    }
  });

  it("refuses long text and unknown fields", async () => {
    const { call } = api();
    for (const body of [
      { title: "x".repeat(101) },
      { intro: "x".repeat(1001) },
      { other: 1 },
      { name: "x".repeat(61) },
      { accent: "red" },
      { accent: "#fff" },
      { heroShade: 20 },
      { hero: "video" },
      { logo: "../../x.png" },
      { about: "x".repeat(20_001) },
      { featured: [FEATURED[0], FEATURED[0]] },
      { featured: [{ type: "map", id: "city" }] },
      { headerLinks: Array(4).fill({ label: "x", url: "https://city.example" }) },
      { footerLinks: Array(9).fill({ label: "x", url: "https://city.example" }) },
      { headerLinks: [{ label: " ", url: "https://city.example" }] },
      { signIn: "no" },
      "x",
    ]) {
      const res = await call("PATCH", body);
      expect(res.status).toBe(400);
      expect((await json(res)).error).toBe("invalid_body");
    }
  });

  it("is for admins only", async () => {
    const { call } = api(false);
    expect((await call("GET")).status).toBe(403);
    expect((await call("PATCH", { enabled: true })).status).toBe(403);
  });
});

describe("PUT /api/…/thumbnail (D-123)", () => {
  const stored: { what: string; id: string; type: string | undefined; size: number }[] = [];
  const thumbnails: ThumbnailService = {
    async forLayer(id, type, bytes) {
      checkThumbnail(type, bytes);
      stored.push({ what: "layer", id, type, size: bytes.byteLength });
      return `/pub/thumbnails/new-${stored.length}`;
    },
    async forMap(id, type, bytes, actor, { automatic = false, replace = false } = {}) {
      checkThumbnail(type, bytes);
      if (!actor?.isAdmin && id !== "mine") throw new ApiError(403, "admin_required", "Not yours.");
      // "chosen" has a picture that someone chose (D-230).
      if (automatic && !replace && id === "chosen") {
        return { url: "/pub/thumbnails/theirs", chosen: true, kept: true };
      }
      stored.push({ what: automatic ? "map, automatic" : "map", id, type, size: bytes.byteLength });
      return { url: `/pub/thumbnails/new-${stored.length}`, chosen: !automatic, kept: false };
    },
    async removeFromMap(id, actor) {
      if (!actor?.isAdmin && id !== "mine") throw new ApiError(403, "admin_required", "Not yours.");
      stored.push({ what: "map, removed", id, type: undefined, size: 0 });
    },
    async ofMap(id, actor) {
      if (!actor?.isAdmin && id === "theirs")
        throw new ApiError(404, "map_not_found", "No such map.");
      if (id === "bare") return null;
      return { body: new Blob([PNG]).stream(), type: "image/png", length: PNG.byteLength };
    },
    async forBasemap(id, type, bytes) {
      checkThumbnail(type, bytes);
      stored.push({ what: "basemap", id, type, size: bytes.byteLength });
      return `/api/basemaps/${id}/thumbnail?v=new-${stored.length}`;
    },
    async ofBasemap() {
      return null;
    },
  };
  function app(isAdmin = true) {
    const a = new Hono<AuthEnv>();
    a.use("*", async (c, next) => {
      c.set("user", testUser({ id: "u1", role: isAdmin ? "admin" : "viewer" }));
      await next();
    });
    a.route("/api", thumbnailRoutes(thumbnails));
    return a;
  }
  const put = (a: Hono<AuthEnv>, path: string, body: Uint8Array, type = "image/png") =>
    a.request(path, { method: "PUT", headers: { "content-type": type }, body });

  beforeEach(() => {
    stored.length = 0;
  });

  it("stores the image and answers its URL", async () => {
    const res = await put(app(), "/api/maps/m1/thumbnail", PNG);
    expect(res.status).toBe(200);
    const body = await json(res);
    expectDocumented("setMapThumbnail", 200, body);
    expect(body).toEqual({ thumbnailUrl: "/pub/thumbnails/new-1", chosen: true });
    const layer = await put(app(), "/api/layers/l1/thumbnail", PNG);
    expect(await json(layer)).toEqual({ thumbnailUrl: "/pub/thumbnails/new-2" });
    expect(stored.map((s) => `${s.what} ${s.id} ${s.type} ${s.size}`)).toEqual([
      "map m1 image/png 11",
      "layer l1 image/png 11",
    ]);
  });

  it("takes the editor's own picture as one that nobody chose, and keeps a chosen one (D-230)", async () => {
    const taken = await put(app(), "/api/maps/m1/thumbnail?automatic=true", PNG);
    const body = await json(taken);
    expectDocumented("setMapThumbnail", 200, body);
    expect(body).toEqual({ thumbnailUrl: "/pub/thumbnails/new-1", chosen: false });
    const kept = await put(app(), "/api/maps/chosen/thumbnail?automatic=true", PNG);
    expect(await json(kept)).toEqual({ thumbnailUrl: "/pub/thumbnails/theirs", chosen: true });
    // Any other value is the caller's choice, as none.
    const own = await put(app(), "/api/maps/chosen/thumbnail?automatic=1", PNG);
    expect(await json(own)).toEqual({ thumbnailUrl: "/pub/thumbnails/new-2", chosen: true });
    // In its place, for "Back to the automatic picture"; alone, `replace` says nothing.
    const back = await put(app(), "/api/maps/chosen/thumbnail?automatic=true&replace=true", PNG);
    expect(await json(back)).toEqual({ thumbnailUrl: "/pub/thumbnails/new-3", chosen: false });
    const alone = await put(app(), "/api/maps/chosen/thumbnail?replace=true", PNG);
    expect(await json(alone)).toEqual({ thumbnailUrl: "/pub/thumbnails/new-4", chosen: true });
    expect(stored.map((s) => `${s.what} ${s.id}`)).toEqual([
      "map, automatic m1",
      "map chosen",
      "map, automatic chosen",
      "map chosen",
    ]);
  });

  it("takes a map's picture off for whoever may edit it (D-230)", async () => {
    const res = await app().request("/api/maps/m1/thumbnail", { method: "DELETE" });
    expect(res.status).toBe(204);
    expect(stored.map((s) => `${s.what} ${s.id}`)).toEqual(["map, removed m1"]);
    const refused = await app(false).request("/api/maps/theirs/thumbnail", { method: "DELETE" });
    expect(refused.status).toBe(403);
  });

  it("refuses another type, other bytes and more than 512 KiB", async () => {
    const wrongType = await put(app(), "/api/maps/m1/thumbnail", PNG, "image/gif");
    expect(wrongType.status).toBe(400);
    expect((await json(wrongType)).error).toBe("invalid_image");
    const wrongBytes = await put(app(), "/api/maps/m1/thumbnail", PNG, "image/jpeg");
    expect(wrongBytes.status).toBe(400);
    expect((await json(wrongBytes)).error).toBe("invalid_image");
    const big = new Uint8Array(512 * 1024 + 1);
    big.set(PNG);
    const tooLarge = await put(app(), "/api/layers/l1/thumbnail", big);
    expect(tooLarge.status).toBe(413);
    expect((await json(tooLarge)).error).toBe("file_too_large");
    expect(stored).toEqual([]);
  });

  it("serves a map's picture to whoever may read it (D-152)", async () => {
    const res = await app(false).request("/api/maps/mine/thumbnail?v=t1");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("image/png");
    expect(res.headers.get("cache-control")).toBe("private, max-age=86400");
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(PNG);
    expect((await app(false).request("/api/maps/theirs/thumbnail")).status).toBe(404);
    const bare = await app().request("/api/maps/bare/thumbnail");
    expect(bare.status).toBe(404);
    expect((await json(bare)).error).toBe("thumbnail_not_found");
  });

  it("checks the map as for an edit", async () => {
    const res = await put(app(false), "/api/maps/theirs/thumbnail", PNG);
    expect(res.status).toBe(403);
    expect((await put(app(false), "/api/maps/mine/thumbnail", PNG)).status).toBe(200);
  });
});
