import { readFileSync } from "node:fs";
import { gzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { OutboundError, type SafeFetchInit, type SafeResponse } from "../net/types.js";
import { HEADER_BYTES } from "../tiles/pmtiles.js";
import {
  applyRules,
  capabilitiesUrl,
  fillTemplate,
  outboundMessage,
  ProbeFailure,
  type ProbeFetcher,
  parseWmsCapabilities,
  probePmtiles,
  probeRemote,
  probeTile,
  probeWms,
  probeXyz,
  readTileJson,
  tileBbox3857,
  wmsGetMapTemplate,
} from "./probe.js";

const fixture = (name: string) =>
  readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8");

interface Call {
  url: string;
  init: SafeFetchInit | undefined;
}

/** A fetcher answering from a function; records every call. */
function fakeFetcher(
  answer: (url: string, init: SafeFetchInit | undefined) => Partial<SafeResponse> | Error,
): ProbeFetcher & { calls: Call[] } {
  const calls: Call[] = [];
  return {
    calls,
    async fetch(url, init) {
      calls.push({ url, init });
      const a = answer(url, init);
      if (a instanceof Error) throw a;
      return {
        url,
        status: a.status ?? 200,
        headers: a.headers ?? new Headers(),
        body: a.body ?? new Uint8Array(),
      };
    },
  };
}

const text = (s: string) => new TextEncoder().encode(s);

describe("WMS capabilities", () => {
  it("reads 1.3.0: named layers, inherited CRS, bounds and styles, formats", () => {
    const caps = parseWmsCapabilities(fixture("wms-1.3.0.xml"));
    expect(caps.version).toBe("1.3.0");
    expect(caps.title).toBe("City maps");
    expect(caps.formats).toEqual(["image/png", "image/jpeg"]);
    expect(caps.layers.map((l) => l.name)).toEqual(["city:roads", "city:parcels", "utm:only"]);
    const [roads, parcels] = caps.layers;
    expect(roads).toEqual({
      name: "city:roads",
      title: "Roads",
      styles: [
        { name: "default", title: "Default & plain" },
        { name: "night", title: "Night" },
      ],
      supports3857: true,
      bounds: [10, 50, 11, 51],
    });
    // Bounds inherited from the parent.
    expect(parcels?.bounds).toEqual([-10, 35, 30, 60]);
    expect(parcels?.supports3857).toBe(true);
  });

  it("reads 1.1.1 with a DOCTYPE, ISO-8859-1, space-separated SRS and EPSG:900913", () => {
    const caps = parseWmsCapabilities(fixture("wms-1.1.1.xml"));
    expect(caps.version).toBe("1.1.1");
    expect(caps.formats).toEqual(["image/png", "image/gif"]);
    expect(caps.layers).toEqual([
      {
        name: "topo",
        title: "Topographic",
        styles: [{ name: "default", title: "Default" }],
        supports3857: true,
        bounds: [-180, -85, 180, 85],
      },
    ]);
  });

  it("refuses a billion-laughs document without expanding it", () => {
    const start = Date.now();
    expect(() => parseWmsCapabilities(fixture("billion-laughs.xml"))).toThrow(ProbeFailure);
    expect(() => parseWmsCapabilities(fixture("billion-laughs.xml"))).toThrow(/entities/);
    expect(Date.now() - start).toBeLessThan(1000);
  });

  it("refuses an external entity, and never reads the file", () => {
    let message = "";
    try {
      parseWmsCapabilities(fixture("external-entity.xml"));
    } catch (e) {
      message = (e as Error).message;
    }
    expect(message).toMatch(/entities/);
    expect(message).not.toMatch(/root:/);
  });

  it("refuses an undeclared entity as not well-formed", () => {
    expect(() => parseWmsCapabilities(fixture("undeclared-entity.xml"))).toThrow(/not well-formed/);
  });

  const capabilities = (layers: string) =>
    `<WMS_Capabilities version="1.3.0"><Capability>${layers}</Capability></WMS_Capabilities>`;

  it("refuses a small document that means a great many styles (D-223)", () => {
    const styles = Array.from({ length: 1000 }, (_, i) => `<Style><Name>s${i}</Name></Style>`);
    const layers = Array.from({ length: 1000 }, (_, i) => `<Layer><Name>l${i}</Name></Layer>`);
    const start = Date.now();
    expect(() =>
      parseWmsCapabilities(capabilities(`<Layer>${styles.join("")}${layers.join("")}</Layer>`)),
    ).toThrow(/too many layers and styles/);
    expect(Date.now() - start).toBeLessThan(1000);
    const some = parseWmsCapabilities(
      capabilities(`<Layer>${styles.slice(0, 20).join("")}${layers.join("")}</Layer>`),
    );
    expect(some.layers).toHaveLength(1000);
    expect(some.layers[999]?.styles).toHaveLength(20);
  });

  it("leaves out names too long to be one, and cuts titles (D-223)", () => {
    const long = "x".repeat(201);
    const { layers } = parseWmsCapabilities(
      capabilities(
        `<Layer><Name>a</Name><Title>${long}</Title><Style><Name>${long}</Name></Style>` +
          `<Layer><Name>${long}</Name></Layer></Layer>`,
      ),
    );
    expect(layers.map((l) => l.name)).toEqual(["a"]);
    expect(layers[0]?.title).toHaveLength(200);
    expect(layers[0]?.styles).toEqual([]);
  });

  it("refuses what is not a capabilities document", () => {
    expect(() => parseWmsCapabilities("<html><body>Hi</body></html>")).toThrow(
      /Not a WMS capabilities document/,
    );
    expect(() => parseWmsCapabilities("not xml at all")).toThrow(ProbeFailure);
  });

  it("asks for 1.3.0, then 1.1.1, keeping the service's own parameters", async () => {
    const fetcher = fakeFetcher((url) =>
      url.includes("VERSION=1.3.0")
        ? new OutboundError("bad_status", "The server answered with status 400.", 400)
        : {
            headers: new Headers({ "content-type": "text/xml" }),
            body: text(fixture("wms-1.1.1.xml")),
          },
    );
    const { probe, capabilities } = await probeWms(
      fetcher,
      "https://wms.example.test/ows?map=city&request=GetMap",
    );
    expect(probe.ok).toBe(true);
    expect(probe.message).toBe("WMS 1.1.1 with 1 named layer.");
    expect(capabilities?.version).toBe("1.1.1");
    expect(fetcher.calls.map((c) => c.url)).toEqual([
      "https://wms.example.test/ows?map=city&SERVICE=WMS&REQUEST=GetCapabilities&VERSION=1.3.0",
      "https://wms.example.test/ows?map=city&SERVICE=WMS&REQUEST=GetCapabilities&VERSION=1.1.1",
    ]);
  });

  it("stops at a refused document", async () => {
    const fetcher = fakeFetcher(() => ({ body: text(fixture("external-entity.xml")) }));
    const { probe } = await probeWms(fetcher, "https://wms.example.test/ows");
    expect(probe.ok).toBe(false);
    expect(probe.message).toMatch(/entities/);
    expect(fetcher.calls).toHaveLength(1);
  });

  it("builds the GetMap template", () => {
    expect(
      wmsGetMapTemplate("https://wms.example.test/ows?map=city&LAYERS=old&bbox=1,2,3,4#x", {
        version: "1.3.0",
        layers: ["city:roads", "city:parcels"],
        styles: ["night"],
      }),
    ).toBe(
      "https://wms.example.test/ows?map=city&SERVICE=WMS&REQUEST=GetMap&VERSION=1.3.0" +
        "&LAYERS=city%3Aroads%2Ccity%3Aparcels&STYLES=night%2C&FORMAT=image%2Fpng" +
        "&TRANSPARENT=true&WIDTH=256&HEIGHT=256&CRS=EPSG%3A3857&BBOX={bbox-epsg-3857}",
    );
    const v111 = wmsGetMapTemplate("https://wms.example.test/ows", {
      version: "1.1.1",
      layers: ["topo"],
      format: "image/jpeg",
    });
    expect(v111).toContain("SRS=EPSG%3A3857");
    expect(v111).not.toContain("CRS=");
    expect(v111).toContain("FORMAT=image%2Fjpeg");
    expect(capabilitiesUrl("https://wms.example.test/ows?service=WFS", "1.3.0")).toBe(
      "https://wms.example.test/ows?SERVICE=WMS&REQUEST=GetCapabilities&VERSION=1.3.0",
    );
  });

  it("derives a template for the chosen layers and refuses unknown ones", async () => {
    const fetcher = fakeFetcher(() => ({ body: text(fixture("wms-1.3.0.xml")) }));
    const picked = await probeRemote(fetcher, {
      protocol: "wms",
      url: "https://wms.example.test/ows",
      options: { wmsLayers: ["city:roads"] },
      rules: null,
    });
    expect(picked.probe.ok).toBe(true);
    expect(picked.derived.kind).toBe("raster");
    expect(picked.derived.options).toMatchObject({
      wmsVersion: "1.3.0",
      wmsLayers: ["city:roads"],
      wmsFormat: "image/png",
      bounds: [10, 50, 11, 51],
    });
    expect(picked.derived.urlTemplate).toContain("LAYERS=city%3Aroads");
    expect(picked.derived.layers).toHaveLength(3);

    const unknown = await probeRemote(fetcher, {
      protocol: "wms",
      url: "https://wms.example.test/ows",
      options: { wmsLayers: ["nope"] },
      rules: null,
    });
    expect(unknown.probe).toMatchObject({ ok: false, message: "The WMS has no layer named nope." });

    // No choice yet: the first layer in EPSG:3857 is suggested.
    const none = await probeRemote(fetcher, {
      protocol: "wms",
      url: "https://wms.example.test/ows",
      options: {},
      rules: null,
    });
    expect(none.derived.options.wmsLayers).toEqual(["city:roads"]);
  });
});

describe("templates and rules", () => {
  it("fills z/x/y, TMS rows and the Web Mercator bbox", () => {
    expect(fillTemplate("https://t.test/{z}/{x}/{y}.png", 3, 2, 1)).toBe(
      "https://t.test/3/2/1.png",
    );
    expect(fillTemplate("https://t.test/{z}/{x}/{-y}.png", 3, 2, 1)).toBe(
      "https://t.test/3/2/6.png",
    );
    expect(fillTemplate("https://t.test/{z}/{x}/{y}.png", 3, 2, 1, "tms")).toBe(
      "https://t.test/3/2/6.png",
    );
    expect(tileBbox3857(0, 0, 0)).toBe(
      "-20037508.342789244,-20037508.342789244,20037508.342789244,20037508.342789244",
    );
    const [minx, miny, maxx, maxy] = tileBbox3857(1, 1, 0).split(",").map(Number);
    expect([minx, miny, maxx, maxy]).toEqual([0, 0, 20037508.342789244, 20037508.342789244]);
    expect(probeTile(0)).toEqual({ z: 0, x: 0, y: 0 });
    expect(probeTile(3)).toEqual({ z: 3, x: 4, y: 4 });
  });

  it("applies query and header rules, with the secret only in values", () => {
    const r = applyRules("https://t.test/a?key=old&drop=1&keep=2", {
      headerRules: [{ name: "Authorization", value: "Bearer {secret}" }],
      queryRules: [{ name: "key", value: "{secret}" }, { name: "drop" }],
      secret: "s3cr3t",
    });
    expect(r.url).toBe("https://t.test/a?key=s3cr3t&keep=2");
    expect(r.headers).toEqual({ authorization: "Bearer s3cr3t" });
    expect(applyRules("https://t.test/a", null)).toEqual({ url: "https://t.test/a", headers: {} });
    expect(() =>
      applyRules("https://t.test/a", {
        headerRules: [],
        queryRules: [{ name: "key", value: "{secret}" }],
        secret: null,
      }),
    ).toThrow(/no secret/);
  });

  it.each([
    [404, /nothing at this address \(404\).*typing errors/],
    [401, /refused the request \(401\)/],
    [429, /too many requests/],
    [503, /has a problem \(503\)/],
    [418, /answered 418/],
  ])("says what a %i means", (status, text) => {
    expect(outboundMessage(new OutboundError("bad_status", "x", status))).toEqual({
      message: expect.stringMatching(text),
      status,
    });
  });

  it("turns guard errors into plain words, never the address", () => {
    const msgs = [
      outboundMessage(new OutboundError("blocked_address", "x")),
      outboundMessage(new OutboundError("bad_status", "The server answered with status 403.", 403)),
      outboundMessage(new OutboundError("timeout", "x")),
      outboundMessage(new Error("connect ECONNREFUSED https://secret.example.test")),
    ];
    expect(msgs).toEqual([
      {
        message:
          "This address is on a private network, which Karta doesn't open. Whoever runs this server can allow it with KARTA_PROXY_ALLOW_PRIVATE.",
      },
      {
        message: "That server refused the request (403). It may want a key or a password.",
        status: 403,
      },
      { message: "That server did not answer in time. Try again later." },
      { message: "The test did not work. Check the address and try again." },
    ]);
  });
});

describe("XYZ probe", () => {
  const png = (type: string) =>
    fakeFetcher(() => ({
      headers: new Headers({ "content-type": type }),
      body: new Uint8Array(10),
    }));

  it("accepts an image for raster, and says what it got", async () => {
    const fetcher = png("image/png");
    const probe = await probeXyz(fetcher, "https://t.test/{z}/{x}/{y}.png", "raster");
    expect(probe).toMatchObject({ ok: true, status: 200, contentType: "image/png", bytes: 10 });
    expect(fetcher.calls[0]?.url).toBe("https://t.test/0/0/0.png");
    expect(typeof probe.ms).toBe("number");
  });

  it("refuses HTML for raster and an image for vector", async () => {
    expect(
      (await probeXyz(png("text/html; charset=utf-8"), "https://t.test/{z}/{x}/{y}", "raster"))
        .message,
    ).toBe("Not a PNG, JPEG, WebP or GIF image.");
    expect(
      (await probeXyz(png("image/png"), "https://t.test/{z}/{x}/{y}", "vector")).message,
    ).toMatch(/Not a vector tile/);
    expect(
      (
        await probeXyz(
          png("application/vnd.mapbox-vector-tile"),
          "https://t.test/{z}/{x}/{y}",
          "vector",
        )
      ).ok,
    ).toBe(true);
  });

  it("reports a failure status", async () => {
    const fetcher = fakeFetcher(
      () => new OutboundError("bad_status", "The server answered with status 403.", 403),
    );
    expect(await probeXyz(fetcher, "https://t.test/{z}/{x}/{y}", "raster")).toMatchObject({
      ok: false,
      status: 403,
      message: "That server refused the request (403). It may want a key or a password.",
    });
  });

  it("sends the rules' headers and query when given", async () => {
    const fetcher = png("image/png");
    await probeXyz(fetcher, "https://t.test/{z}/{x}/{y}.png?a=1", "raster", {
      minZoom: 2,
      rules: {
        headerRules: [{ name: "X-Key", value: "{secret}" }],
        queryRules: [{ name: "k", value: "{secret}" }],
        secret: "zz",
      },
    });
    expect(fetcher.calls[0]?.url).toBe("https://t.test/2/2/2.png?a=1&k=zz");
    expect(fetcher.calls[0]?.init?.headers).toEqual({ "x-key": "zz" });
  });
});

describe("TileJSON", () => {
  it("reads a vector TileJSON, the template made absolute", () => {
    const info = readTileJson(
      {
        tilejson: "3.0.0",
        tiles: ["../tiles/{z}/{x}/{y}.pbf"],
        minzoom: 2,
        maxzoom: 14,
        bounds: [-10, 40, 10, 60],
        attribution: "© Someone",
        vector_layers: [{ id: "roads" }, { id: "water" }, { nope: true }],
      },
      "https://t.test/data/v3.json",
    );
    expect(info).toEqual({
      kind: "vector",
      template: "https://t.test/tiles/{z}/{x}/{y}.pbf",
      minZoom: 2,
      maxZoom: 14,
      bounds: [-10, 40, 10, 60],
      attribution: "© Someone",
      sourceLayers: ["roads", "water"],
      scheme: undefined,
    });
  });

  it("reads a raster TileJSON by its format", () => {
    const info = readTileJson(
      { tiles: ["https://t.test/{z}/{x}/{y}"], format: "png", scheme: "tms" },
      "https://t.test/x.json",
    );
    expect(info.kind).toBe("raster");
    expect(info.scheme).toBe("tms");
    expect(info.sourceLayers).toBeUndefined();
  });

  it("refuses a document without tiles", () => {
    expect(() => readTileJson({ name: "x" }, "https://t.test/x.json")).toThrow(/no tiles/);
    expect(() => readTileJson([], "https://t.test/x.json")).toThrow(/Not a TileJSON/);
  });

  it("probes and derives the options, the admin's winning", async () => {
    const fetcher = fakeFetcher(() => ({
      body: text(
        JSON.stringify({
          tiles: ["https://t.test/{z}/{x}/{y}.pbf"],
          maxzoom: 12,
          vector_layers: [{ id: "roads" }],
        }),
      ),
    }));
    const { probe, derived } = await probeRemote(fetcher, {
      protocol: "tilejson",
      url: "https://t.test/tiles.json",
      options: { maxZoom: 10 },
      rules: null,
    });
    expect(probe.ok).toBe(true);
    expect(derived).toEqual({
      kind: "vector",
      urlTemplate: "https://t.test/{z}/{x}/{y}.pbf",
      options: { maxZoom: 10, sourceLayers: ["roads"] },
      sourceLayers: ["roads"],
    });
  });

  it("says when the answer is not JSON", async () => {
    const fetcher = fakeFetcher(() => ({ body: text("<html>") }));
    const { probe } = await probeRemote(fetcher, {
      protocol: "tilejson",
      url: "https://t.test/tiles.json",
      options: {},
      rules: null,
    });
    expect(probe).toMatchObject({ ok: false, message: "The response is not JSON." });
  });
});

/** A PMTiles v3 file with just a header and gzipped metadata. */
function pmtilesFile(tileType: number, metadata: unknown): Uint8Array {
  const meta = gzipSync(Buffer.from(JSON.stringify(metadata)));
  const out = new Uint8Array(HEADER_BYTES + meta.byteLength);
  const v = new DataView(out.buffer);
  out.set(text("PMTiles"), 0);
  out[7] = 3;
  v.setBigUint64(24, BigInt(HEADER_BYTES), true);
  v.setBigUint64(32, BigInt(meta.byteLength), true);
  v.setUint8(97, 2); // gzip
  v.setUint8(99, tileType);
  v.setUint8(100, 1);
  v.setUint8(101, 9);
  v.setInt32(102, 5e7, true);
  v.setInt32(106, 45e7, true);
  v.setInt32(110, 15e7, true);
  v.setInt32(114, 55e7, true);
  out.set(meta, HEADER_BYTES);
  return out;
}

/** Serves a file by range, as the guard does with `range`. */
const rangeFetcher = (file: Uint8Array) =>
  fakeFetcher((_url, init) => {
    const r = init?.range;
    return {
      status: r ? 206 : 200,
      body: r ? file.slice(r.offset, r.offset + r.length) : file,
    };
  });

describe("PMTiles probe", () => {
  it("reads the header and metadata of a vector file by range", async () => {
    const fetcher = rangeFetcher(
      pmtilesFile(1, { vector_layers: [{ id: "roads" }], attribution: "© OSM" }),
    );
    const { probe, info } = await probePmtiles(fetcher, "https://t.test/a.pmtiles");
    expect(probe.ok).toBe(true);
    expect(info).toEqual({
      kind: "vector",
      tileType: "mvt",
      minZoom: 1,
      maxZoom: 9,
      bounds: [5, 45, 15, 55],
      attribution: "© OSM",
      sourceLayers: ["roads"],
    });
    expect(fetcher.calls.map((c) => c.init?.range)).toEqual([
      { offset: 0, length: HEADER_BYTES },
      { offset: HEADER_BYTES, length: expect.any(Number) },
    ]);
  });

  it("derives a raster layer from a PNG file", async () => {
    const { derived } = await probeRemote(rangeFetcher(pmtilesFile(2, {})), {
      protocol: "pmtiles",
      url: "https://t.test/a.pmtiles",
      options: {},
      rules: null,
    });
    expect(derived.kind).toBe("raster");
    expect(derived.options.tileType).toBe("png");
    expect(derived.urlTemplate).toBe("https://t.test/a.pmtiles");
  });

  it("refuses a file whose directory is too large to serve (D-223)", async () => {
    const file = pmtilesFile(1, {});
    new DataView(file.buffer).setBigUint64(16, 5n * 1024n * 1024n, true);
    const { probe } = await probePmtiles(rangeFetcher(file), "https://t.test/a.pmtiles");
    expect(probe).toMatchObject({
      ok: false,
      message: expect.stringMatching(/^The PMTiles file's directory is too large/),
    });
  });

  it("refuses what is not PMTiles", async () => {
    const { probe } = await probePmtiles(
      rangeFetcher(text("<html>not here</html>")),
      "https://t.test/a.pmtiles",
    );
    expect(probe).toMatchObject({ ok: false, message: "Not a PMTiles version 3 file." });
  });
});
