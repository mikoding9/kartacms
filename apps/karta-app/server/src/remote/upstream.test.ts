import { describe, expect, it } from "vitest";
import {
  parseTile,
  tileBbox3857,
  UpstreamRequestError,
  type UpstreamSource,
  upstreamFileRequest,
  upstreamRequest,
} from "./upstream.js";

const source = (over: Partial<UpstreamSource> = {}): UpstreamSource => ({
  protocol: "xyz",
  urlTemplate: "https://tiles.example/{z}/{x}/{y}.png",
  options: {},
  headerRules: [],
  queryRules: [],
  ...over,
});

const E = 20037508.342789244;

describe("parseTile", () => {
  it("accepts decimal integers inside the tile matrix", () => {
    expect(parseTile("0", "0", "0")).toEqual({ z: 0, x: 0, y: 0 });
    expect(parseTile("3", "7", "7")).toEqual({ z: 3, x: 7, y: 7 });
    expect(parseTile("24", "16777215", "0")).toEqual({ z: 24, x: 16777215, y: 0 });
  });

  it("refuses anything else", () => {
    for (const [z, x, y] of [
      ["25", "0", "0"],
      ["3", "8", "0"],
      ["3", "0", "8"],
      ["-1", "0", "0"],
      ["1.0", "0", "0"],
      ["1", "0x1", "0"],
      ["1", "1e0", "0"],
      ["1", " 1", "0"],
      ["1", "0", "0.png"],
      ["1", "0", "0?x=1"],
      ["1", "0", "../0"],
      ["", "0", "0"],
      ["123456789", "0", "0"],
    ] as const) {
      expect(parseTile(z, x, y), `${z}/${x}/${y}`).toBeUndefined();
    }
  });
});

describe("upstreamRequest", () => {
  it("fills {z}, {x}, {y} and {-y}", () => {
    expect(upstreamRequest(source(), null, 3, 5, 1).url).toBe("https://tiles.example/3/5/1.png");
    const tms = source({ urlTemplate: "https://tiles.example/{z}/{x}/{-y}.png" });
    expect(upstreamRequest(tms, null, 3, 5, 1).url).toBe("https://tiles.example/3/5/6.png");
    expect(upstreamRequest(tms, null, 0, 0, 0).url).toBe("https://tiles.example/0/0/0.png");
  });

  it("flips {y} for a source with the TMS scheme", () => {
    const tms = source({ options: { scheme: "tms" } });
    expect(upstreamRequest(tms, null, 3, 5, 1).url).toBe("https://tiles.example/3/5/6.png");
  });

  it("fills percent-encoded placeholders, and placeholders in the query string", () => {
    const s = source({ urlTemplate: "https://t.example/tiles?z=%7Bz%7D&x={x}&y=%7by%7D" });
    expect(upstreamRequest(s, null, 2, 1, 3).url).toBe("https://t.example/tiles?z=2&x=1&y=3");
  });

  it("computes the WMS bounding box in EPSG:3857 metres", () => {
    expect(tileBbox3857(0, 0, 0)).toEqual([-E, -E, E, E]);
    expect(tileBbox3857(1, 0, 0)).toEqual([-E, 0, 0, E]);
    expect(tileBbox3857(1, 1, 1)).toEqual([0, -E, E, 0]);
    const wms = source({
      protocol: "wms",
      urlTemplate:
        "https://wms.example/ows?SERVICE=WMS&REQUEST=GetMap&LAYERS=roads&BBOX={bbox-epsg-3857}&WIDTH=256",
    });
    const url = new URL(upstreamRequest(wms, null, 2, 1, 2).url);
    const q = E / 2;
    expect(url.searchParams.get("BBOX")).toBe(`${-q},${-q},0,0`);
    expect(url.searchParams.get("LAYERS")).toBe("roads");
    const encoded = source({
      protocol: "wms",
      urlTemplate: "https://wms.example/ows?BBOX=%7Bbbox-epsg-3857%7D",
    });
    expect(new URL(upstreamRequest(encoded, null, 0, 0, 0).url).searchParams.get("BBOX")).toBe(
      `${-E},${-E},${E},${E}`,
    );
  });

  it("keeps full precision in the bounding box", () => {
    const [minx, , maxx] = tileBbox3857(20, 549_755, 335_872);
    const wms = source({
      protocol: "wms",
      urlTemplate: "https://w.example/?BBOX={bbox-epsg-3857}",
    });
    const bbox = new URL(upstreamRequest(wms, null, 20, 549_755, 335_872).url).searchParams
      .get("BBOX")
      ?.split(",")
      .map(Number);
    expect(bbox?.[0]).toBe(minx);
    expect(bbox?.[2]).toBe(maxx);
  });

  it("applies query rules: set, replace and remove", () => {
    const s = source({
      urlTemplate: "https://t.example/{z}/{x}/{y}.png?style=day&debug=1",
      queryRules: [
        { name: "style", value: "night" },
        { name: "debug" },
        { name: "key", value: "a b&c" },
      ],
    });
    const url = new URL(upstreamRequest(s, null, 1, 0, 0).url);
    expect(url.searchParams.get("style")).toBe("night");
    expect(url.searchParams.has("debug")).toBe(false);
    expect(url.searchParams.get("key")).toBe("a b&c");
  });

  it("fills {secret} in rule values only", () => {
    const s = source({
      urlTemplate: "https://t.example/{z}/{x}/{y}.png?literal={secret}",
      headerRules: [
        { name: "Authorization", value: "Bearer {secret}" },
        { name: "X-Plain", value: "plain" },
      ],
      queryRules: [{ name: "api_key", value: "{secret}" }],
    });
    const req = upstreamRequest(s, "s3cr3t", 1, 0, 0);
    expect(req.headers).toEqual({ authorization: "Bearer s3cr3t", "x-plain": "plain" });
    const url = new URL(req.url);
    expect(url.searchParams.get("api_key")).toBe("s3cr3t");
    // The template is never filled with the secret (D-093).
    expect(url.searchParams.get("literal")).toBe("{secret}");
  });

  it("refuses to build a request whose rules need a missing secret", () => {
    const s = source({ headerRules: [{ name: "Authorization", value: "Bearer {secret}" }] });
    expect(() => upstreamRequest(s, null, 0, 0, 0)).toThrow(UpstreamRequestError);
    const q = source({ queryRules: [{ name: "key", value: "{secret}" }] });
    expect(() => upstreamRequest(q, null, 0, 0, 0)).toThrow(/secret/);
    // Rules without {secret} need none.
    expect(() =>
      upstreamRequest(source({ queryRules: [{ name: "a", value: "b" }] }), null, 0, 0, 0),
    ).not.toThrow();
  });

  it("refuses tiles outside the matrix", () => {
    for (const [z, x, y] of [
      [25, 0, 0],
      [2, 4, 0],
      [2, 0, 4],
      [-1, 0, 0],
      [1.5, 0, 0],
      [2, Number.NaN, 0],
    ]) {
      expect(() => upstreamRequest(source(), null, z ?? 0, x ?? 0, y ?? 0)).toThrow(
        UpstreamRequestError,
      );
    }
  });

  it("lets no client input reach the URL other than the coordinates", () => {
    const s = source({
      urlTemplate: "https://tiles.example/{z}/{x}/{y}.png?k=v",
      queryRules: [{ name: "token", value: "{secret}" }],
    });
    const url = new URL(upstreamRequest(s, "sec", 4, 3, 2).url);
    expect(url.origin).toBe("https://tiles.example");
    expect(url.pathname).toBe("/4/3/2.png");
    expect([...url.searchParams.keys()].sort()).toEqual(["k", "token"]);
  });
});

describe("upstreamFileRequest", () => {
  it("applies the rules to the file URL, with no coordinates", () => {
    const req = upstreamFileRequest(
      source({
        protocol: "pmtiles",
        urlTemplate: "https://files.example/world.pmtiles?v=2",
        headerRules: [{ name: "X-Key", value: "{secret}" }],
        queryRules: [{ name: "sig", value: "x{secret}" }],
      }),
      "abc",
    );
    expect(req.url).toBe("https://files.example/world.pmtiles?v=2&sig=xabc");
    expect(req.headers).toEqual({ "x-key": "abc" });
  });
});
