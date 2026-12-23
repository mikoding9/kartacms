/**
 * The proxy route end to end (D-092): `/pub/layers/:slug/tiles/:z/:x/:y`
 * through the real guard to a stub upstream on 127.0.0.1, which the tests
 * allow through KARTA_PROXY_ALLOW_PRIVATE's matcher (and which is refused
 * without it). No database: the catalog is a snapshot.
 */
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import http from "node:http";
import type { AddressInfo, Socket } from "node:net";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { CachedLayer, CachedMap, CachedRemote } from "../catalog/cache.js";
import { type AllowPrivate, NO_PRIVATE, parseAllowPrivate } from "../net/addresses.js";
import { createProxyFetcher, type ProxyFetcher } from "../net/safe-fetch.js";
import { pubRoutes } from "../routes/pub.js";
import { createSecretBox } from "../secrets.js";
import { noBundledGlyphs, snapshotOf } from "../testing/catalog.js";
import { objectStore } from "../testing/pub.js";
import { createArchiveReader } from "../tiles/pmtiles.js";
import { createTileTokenService } from "../tiles/token.js";
import { createRemoteProxy } from "./proxy.js";

const SECRET = "stub-secret-7f3a9c";
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
const MVT = Buffer.from([0x1a, 0x02, 0x08, 0x01]);
/** tippecanoe output with one tile per zoom: 1/1/0, 2/2/1, 3/4/2, 4/8/5. */
const PLACES = readFileSync(new URL("../tiles/fixtures/places.pmtiles", import.meta.url));

// ---------------------------------------------------------------------------
// The stub upstream

interface Seen {
  path: string;
  headers: http.IncomingHttpHeaders;
}
const seen: Seen[] = [];
const sockets = new Set<Socket>();
let stub: http.Server;
let port: number;
let origin: string;

beforeAll(async () => {
  stub = http.createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://stub");
    seen.push({ path: `${url.pathname}${url.search}`, headers: req.headers });
    const parts = url.pathname.split("/").filter(Boolean);
    switch (parts[0]) {
      case "raster": {
        // /raster/{z}/{x}/{y}.png: a tile only at z <= 3.
        if (Number(parts[1]) > 3) {
          res.writeHead(404).end();
          return;
        }
        res.writeHead(200, {
          "content-type": "image/png",
          etag: '"r-1"',
          "cache-control": "public, max-age=3600",
          "set-cookie": "upstream=1",
          "x-internal": "do-not-pass",
        });
        res.end(PNG);
        return;
      }
      case "vector":
        if (Number(parts[1]) > 3) {
          res.writeHead(404).end();
          return;
        }
        res.writeHead(200, { "content-type": "application/x-protobuf" });
        res.end(MVT);
        return;
      case "html":
        res.writeHead(200, { "content-type": "text/html" });
        res.end("<html>login</html>");
        return;
      case "slow":
        setTimeout(() => {
          if (!res.destroyed) res.writeHead(200, { "content-type": "image/png" }).end(PNG);
        }, 1000);
        return;
      case "huge":
        res.writeHead(200, { "content-type": "image/png" });
        res.end(Buffer.alloc(64 * 1024, 1));
        return;
      case "to-private":
        res.writeHead(302, { location: "http://10.0.0.1/raster/0/0/0.png" });
        res.end();
        return;
      case "places.pmtiles": {
        const m = /^bytes=(\d+)-(\d+)$/.exec(req.headers.range ?? "");
        if (!m) {
          res.writeHead(200).end(PLACES);
          return;
        }
        const start = Number(m[1]);
        const end = Math.min(Number(m[2]), PLACES.length - 1);
        res.writeHead(206, { "content-range": `bytes ${start}-${end}/${PLACES.length}` });
        res.end(PLACES.subarray(start, end + 1));
        return;
      }
      default:
        res.writeHead(404).end();
    }
  });
  stub.on("connection", (s) => {
    sockets.add(s);
    s.on("close", () => sockets.delete(s));
  });
  await new Promise<void>((resolve) => stub.listen(0, "127.0.0.1", resolve));
  port = (stub.address() as AddressInfo).port;
  origin = `http://127.0.0.1:${port}`;
});

afterAll(async () => {
  for (const s of sockets) s.destroy();
  await new Promise<void>((resolve) => stub.close(() => resolve()));
});

beforeEach(() => {
  seen.length = 0;
});

// ---------------------------------------------------------------------------
// The catalog and the app

const box = createSecretBox({ key: randomBytes(32) });
const tokens = createTileTokenService({ secret: "t".repeat(40), ttlSeconds: 300 });

function remoteLayer(
  slug: string,
  kind: "raster" | "vector",
  remote: Partial<CachedRemote> & Pick<CachedRemote, "protocol" | "urlTemplate">,
  visibility: "public" | "private" = "public",
): CachedLayer {
  return {
    id: `id-${slug}`,
    slug,
    kind,
    sourceType: "remote",
    visibility,
    mode: "live",
    title: slug,
    minZoom: 0,
    maxZoom: 22,
    updatedAt: new Date(0),
    remote: {
      url: remote.urlTemplate,
      options: {},
      proxy: true,
      headerRules: [],
      queryRules: [],
      hasSecret: false,
      ...remote,
    },
  } as CachedLayer;
}

const t = (path: string) => `${origin}/${path}`;
/** Built once the stub has its port. */
const layers = (): CachedLayer[] => [
  remoteLayer("raster", "raster", {
    protocol: "xyz",
    urlTemplate: t("raster/{z}/{x}/{y}.png?style=day"),
    headerRules: [{ name: "Authorization", value: "Bearer {secret}" }],
    queryRules: [{ name: "key", value: "{secret}" }],
    hasSecret: true,
  }),
  remoteLayer("vector", "vector", {
    protocol: "vector_xyz",
    urlTemplate: t("vector/{z}/{x}/{y}.pbf"),
  }),
  remoteLayer("wms", "raster", {
    protocol: "wms",
    urlTemplate: t("raster/0/0/0.png?REQUEST=GetMap&BBOX={bbox-epsg-3857}"),
  }),
  remoteLayer("html", "raster", { protocol: "xyz", urlTemplate: t("html/{z}/{x}/{y}") }),
  remoteLayer("slow", "raster", { protocol: "xyz", urlTemplate: t("slow/{z}/{x}/{y}") }),
  remoteLayer("huge", "raster", { protocol: "xyz", urlTemplate: t("huge/{z}/{x}/{y}") }),
  remoteLayer("redirect", "raster", { protocol: "xyz", urlTemplate: t("to-private/{z}") }),
  remoteLayer("pm", "vector", {
    protocol: "pmtiles",
    urlTemplate: t("places.pmtiles"),
    headerRules: [{ name: "X-Key", value: "{secret}" }],
    hasSecret: true,
  }),
  remoteLayer("unproxied", "raster", {
    protocol: "xyz",
    urlTemplate: t("raster/{z}/{x}/{y}.png"),
    proxy: false,
  }),
  remoteLayer(
    "private",
    "raster",
    { protocol: "xyz", urlTemplate: t("raster/{z}/{x}/{y}.png") },
    "private",
  ),
  remoteLayer("zoomed", "raster", {
    protocol: "xyz",
    urlTemplate: t("raster/{z}/{x}/{y}.png"),
    options: { minZoom: 2, maxZoom: 3 },
  }),
];
const publicMap: CachedMap = {
  id: "map-1",
  slug: "open-map",
  title: "Open",
  description: null,
  basemapId: null,
  noBasemap: true,
  visibility: "public",
  view: null,
  ownerId: null,
  openedLayerIds: new Set(["id-private"]),
  teams: new Map(),
  layers: [{ layerId: "id-private", styleId: null, visible: true, opacity: 1 }],
};

let fetcher: ProxyFetcher | undefined;

function app(options: { allowPrivate?: AllowPrivate; timeoutMs?: number; maxBytes?: number } = {}) {
  fetcher?.close();
  fetcher = createProxyFetcher({
    timeoutMs: options.timeoutMs ?? 2000,
    maxBytes: options.maxBytes ?? 1024 * 1024,
    allowPrivate: options.allowPrivate ?? parseAllowPrivate("127.0.0.1"),
    maxInFlight: 4,
    queue: 4,
    queueTimeoutMs: 500,
  });
  const logs: string[] = [];
  const LAYERS = layers();
  const secrets = new Map(
    LAYERS.filter((l) => l.remote?.hasSecret).map((l) => [l.id, box.encrypt(SECRET)]),
  );
  const snapshot = snapshotOf({
    layersById: new Map(LAYERS.map((l) => [l.id, l])),
    layersBySlug: new Map(LAYERS.map((l) => [l.slug, l])),
    mapsById: new Map([[publicMap.id, publicMap]]),
    mapsBySlug: new Map([[publicMap.slug, publicMap]]),
    remoteSecrets: secrets,
  });
  const routes = pubRoutes({
    catalog: { listening: true, current: async () => snapshot },
    tokens,
    basemapStyles: { get: async () => undefined },
    ogcBaseUrl: "http://maps.example/ogc",
    pubBaseUrl: "http://maps.example/pub",
    glyphs: noBundledGlyphs,
    storage: objectStore(new Map()),
    remoteProxy: createRemoteProxy({
      fetcher,
      secrets: box,
      pmtiles: createArchiveReader({ cacheBytes: 1024 * 1024 }),
      maxBytes: options.maxBytes ?? 1024 * 1024,
      log: (m) => logs.push(m),
    }),
  });
  return { routes, logs };
}

afterAll(() => fetcher?.close());

/** The whole response as text: status, every header and the body. */
async function everything(res: Response): Promise<string> {
  const body = Buffer.from(await res.arrayBuffer()).toString("latin1");
  return `${res.status}\n${[...res.headers].map(([k, v]) => `${k}: ${v}`).join("\n")}\n${body}`;
}

// ---------------------------------------------------------------------------

describe("GET /pub/layers/:slug/tiles/:z/:x/:y", () => {
  it("serves a raster tile with the secret applied upstream, never to the client", async () => {
    const { routes, logs } = app();
    const res = await routes.request("/layers/raster/tiles/2/1/3");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("image/png");
    expect(res.headers.get("etag")).toBe('"r-1"');
    expect(res.headers.get("cache-control")).toBe("public, max-age=3600");
    expect(res.headers.get("set-cookie")).toBeNull();
    expect(res.headers.get("x-internal")).toBeNull();
    expect(Buffer.from(await res.clone().arrayBuffer()).equals(PNG)).toBe(true);

    expect(seen).toHaveLength(1);
    expect(seen[0]?.path).toBe(`/raster/2/1/3.png?style=day&key=${SECRET}`);
    expect(seen[0]?.headers.authorization).toBe(`Bearer ${SECRET}`);

    const text = await everything(res);
    expect(text).not.toContain(SECRET);
    expect(logs.join("\n")).not.toContain(SECRET);
  });

  it("answers a raster tile upstream lacks with 404", async () => {
    const { routes } = app();
    expect((await routes.request("/layers/raster/tiles/5/0/0")).status).toBe(404);
  });

  it("serves a vector tile as MVT, and 204 where upstream has none", async () => {
    const { routes } = app();
    const res = await routes.request("/layers/vector/tiles/1/0/1");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("application/vnd.mapbox-vector-tile");
    expect(res.headers.get("cache-control")).toBe("public, no-cache");
    expect(Buffer.from(await res.arrayBuffer()).equals(MVT)).toBe(true);
    expect((await routes.request("/layers/vector/tiles/5/0/0")).status).toBe(204);
  });

  it("answers 304 for the ETag the client has", async () => {
    const { routes } = app();
    const res = await routes.request("/layers/raster/tiles/1/0/0", {
      headers: { "If-None-Match": '"r-1"' },
    });
    expect(res.status).toBe(304);
    expect(res.headers.get("etag")).toBe('"r-1"');
  });

  it("fills the WMS bounding box", async () => {
    const { routes } = app();
    expect((await routes.request("/layers/wms/tiles/1/1/0")).status).toBe(200);
    const bbox = new URL(seen[0]?.path ?? "", "http://x").searchParams.get("BBOX");
    expect(bbox).toBe("0,0,20037508.342789244,20037508.342789244");
  });

  it("lets no client path, query string or header reach the upstream", async () => {
    const { routes } = app();
    const res = await routes.request(
      "/layers/raster/tiles/2/1/3?key=evil&url=http://evil.test/&style=night&map=x",
      {
        headers: {
          Cookie: "session=abc",
          "X-Forwarded-For": "1.2.3.4",
          Referer: "http://client.example/",
          Range: "bytes=0-10",
          "X-Custom": "client",
        },
      },
    );
    expect(res.status).toBe(200);
    expect(seen).toHaveLength(1);
    expect(seen[0]?.path).toBe(`/raster/2/1/3.png?style=day&key=${SECRET}`);
    const h = seen[0]?.headers ?? {};
    for (const name of ["cookie", "x-forwarded-for", "referer", "range", "x-custom"]) {
      expect(h[name], name).toBeUndefined();
    }

    for (const path of [
      "/layers/raster/tiles/2/1/3/extra",
      "/layers/raster/tiles/2/1/3.png",
      "/layers/raster/tiles/2/1/..%2F..%2Fadmin",
      "/layers/raster/tiles/2/4/0",
      "/layers/raster/tiles/25/0/0",
      "/layers/raster/tiles/2/1/0x1",
    ]) {
      expect((await routes.request(path)).status, path).toBe(404);
    }
    expect(seen).toHaveLength(1);
  });

  it("refuses the stub without the allowlist entry", async () => {
    const { routes, logs } = app({ allowPrivate: NO_PRIVATE });
    const res = await routes.request("/layers/vector/tiles/1/0/1");
    expect(res.status).toBe(502);
    expect(seen).toHaveLength(0);
    expect(logs).toEqual(["Remote layer id-vector: upstream blocked_address."]);
  });

  it("refuses a redirect to a private address", async () => {
    const { routes } = app();
    const res = await routes.request("/layers/redirect/tiles/0/0/0");
    expect(res.status).toBe(502);
    expect(seen).toHaveLength(1);
  });

  it("answers 504 on a timeout and 502 on an oversize tile, with generic errors", async () => {
    const { routes } = app({ timeoutMs: 200, maxBytes: 16 * 1024 });
    const slow = await routes.request("/layers/slow/tiles/0/0/0");
    expect(slow.status).toBe(504);
    const huge = await routes.request("/layers/huge/tiles/0/0/0");
    expect(huge.status).toBe(502);
    for (const res of [slow, huge]) {
      const body = (await res.clone().json()) as { error: string; message: string };
      expect(Object.keys(body).sort()).toEqual(["error", "message"]);
      const text = await everything(res);
      expect(text).not.toContain("127.0.0.1");
      expect(text).not.toContain(String(port));
      expect(text).not.toContain(SECRET);
    }
  });

  it("answers 502 for a content type that does not fit", async () => {
    const { routes } = app();
    expect((await routes.request("/layers/html/tiles/0/0/0")).status).toBe(502);
  });

  it("reads remote PMTiles by range, with the rules, and serves them as tiles", async () => {
    const { routes } = app();
    const res = await routes.request("/layers/pm/tiles/4/8/5");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("application/vnd.mapbox-vector-tile");
    expect((await res.arrayBuffer()).byteLength).toBeGreaterThan(0);
    expect(seen.length).toBeGreaterThanOrEqual(2);
    for (const s of seen) {
      expect(s.path).toBe("/places.pmtiles");
      expect(s.headers.range).toMatch(/^bytes=\d+-\d+$/);
      expect(s.headers["x-key"]).toBe(SECRET);
    }
    // A tile the file lacks, and the client's own Range never goes upstream.
    seen.length = 0;
    const none = await routes.request("/layers/pm/tiles/4/0/0", {
      headers: { Range: "bytes=0-1000000" },
    });
    expect(none.status).toBe(204);
    for (const s of seen) expect(s.headers.range).not.toBe("bytes=0-1000000");
  });

  it("is 404 for unknown, unproxied and out-of-range layers, without fetching", async () => {
    const { routes } = app();
    for (const path of [
      "/layers/nope/tiles/0/0/0",
      "/layers/unproxied/tiles/0/0/0",
      "/layers/zoomed/tiles/1/0/0",
      "/layers/zoomed/tiles/4/0/0",
    ]) {
      expect((await routes.request(path)).status, path).toBe(404);
    }
    expect(seen).toHaveLength(0);
    expect((await routes.request("/layers/zoomed/tiles/2/0/0")).status).toBe(200);
  });

  it("checks access: 404 for a private layer without a token, 200 with one or through a public map", async () => {
    const { routes } = app();
    expect((await routes.request("/layers/private/tiles/0/0/0")).status).toBe(404);
    expect(seen).toHaveLength(0);

    const viaMap = await routes.request("/layers/private/tiles/0/0/0?map=open-map");
    expect(viaMap.status).toBe(200);
    expect(viaMap.headers.get("cache-control")).toBe("public, max-age=3600");

    const { token } = await tokens.issue({ sub: "admin", teams: [], admin: true });
    const withToken = await routes.request("/layers/private/tiles/0/0/0", {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(withToken.status).toBe(200);
    expect(withToken.headers.get("cache-control")).toBe("private, max-age=3600");
    expect(withToken.headers.get("vary")).toBe("Authorization");

    const bad = await routes.request("/layers/private/tiles/0/0/0?token=garbage");
    expect(bad.status).toBe(401);
  });
});
