import { describe, expect, it } from "vitest";
import { OutboundError, type SafeResponse } from "../net/types.js";
import { type BasemapFetchers, checkBasemap, firstTileUrl, hasTilePlaceholders } from "./check.js";

const STYLE = {
  version: 8,
  name: " Streets ",
  sources: {
    a: { type: "vector", tiles: ["https://t.example/{z}/{x}/{y}.pbf"], attribution: "© A" },
    b: { type: "raster", tiles: ["https://r.example/{z}/{x}/{y}.png"], attribution: "© B" },
  },
  layers: [{ id: "bg", type: "background" }],
};

/** Fetchers that answer from the given functions, recording the URLs. */
function fetchers(
  style: (url: string) => unknown,
  tile: (url: string) => Partial<SafeResponse> = () => ({}),
): BasemapFetchers & { asked: string[] } {
  const asked: string[] = [];
  return {
    asked,
    style: {
      async fetchJson(url) {
        asked.push(url);
        return { url, json: style(url) };
      },
    },
    tile: {
      async fetch(url) {
        asked.push(url);
        const r = tile(url);
        return { url, status: 200, headers: new Headers(), body: new Uint8Array(), ...r };
      },
    },
  };
}

const fail = (code: ConstructorParameters<typeof OutboundError>[0]) => () => {
  throw new OutboundError(code, `failed: ${code}`);
};

describe("checkBasemap: vector_style", () => {
  it("accepts a valid style and returns its name and attribution", async () => {
    const f = fetchers(() => STYLE);
    expect(await checkBasemap(f, "vector_style", "https://t.example/style.json")).toEqual({
      ok: true,
      name: "Streets",
      attribution: "© A © B",
    });
    expect(f.asked).toEqual(["https://t.example/style.json"]);
  });

  it("is unreachable when the fetch fails", async () => {
    for (const code of ["timeout", "network", "bad_status", "blocked_address"] as const) {
      const r = await checkBasemap(fetchers(fail(code)), "vector_style", "https://t.example/s");
      expect(r, code).toMatchObject({ ok: false, error: "basemap_unreachable" });
    }
  });

  it("is invalid when the answer is not JSON, or not a valid style", async () => {
    const notJson = await checkBasemap(
      fetchers(fail("bad_body")),
      "vector_style",
      "https://t.example/s",
    );
    expect(notJson).toMatchObject({ ok: false, error: "invalid_basemap" });
    for (const json of [
      [1, 2],
      { version: 7, sources: {}, layers: [] },
      { version: 8, sources: {}, layers: [{ id: "x", type: "fill", source: "missing" }] },
    ]) {
      const r = await checkBasemap(
        fetchers(() => json),
        "vector_style",
        "https://t.example/s",
      );
      expect(r, JSON.stringify(json)).toMatchObject({ ok: false, error: "invalid_basemap" });
    }
  });

  it("refuses URLs that are not http(s)", async () => {
    const f = fetchers(() => STYLE);
    expect(await checkBasemap(f, "vector_style", "file:///etc/passwd")).toMatchObject({
      ok: false,
      error: "invalid_basemap",
    });
    expect(await checkBasemap(f, "vector_style", "nope")).toMatchObject({ ok: false });
    expect(f.asked).toEqual([]);
  });
});

describe("checkBasemap: raster_tiles", () => {
  const png = () => ({ headers: new Headers({ "content-type": "image/png" }) });

  it("fetches tile 0/0/0 and wants an image", async () => {
    const f = fetchers(() => undefined, png);
    expect(await checkBasemap(f, "raster_tiles", "https://r.example/{z}/{x}/{y}.png")).toEqual({
      ok: true,
    });
    expect(await checkBasemap(f, "raster_tiles", "https://r.example/{z}/{x}/{-y}.png")).toEqual({
      ok: true,
    });
    expect(f.asked).toEqual(["https://r.example/0/0/0.png", "https://r.example/0/0/0.png"]);
  });

  it("refuses a URL without the placeholders, without fetching", async () => {
    const f = fetchers(() => undefined, png);
    for (const url of ["https://r.example/tiles.png", "https://r.example/{z}/{x}.png"]) {
      expect(await checkBasemap(f, "raster_tiles", url), url).toMatchObject({
        ok: false,
        error: "invalid_basemap",
      });
    }
    expect(f.asked).toEqual([]);
  });

  it("refuses a tile that is not an image", async () => {
    const html = fetchers(
      () => undefined,
      () => ({ headers: new Headers({ "content-type": "text/html" }) }),
    );
    expect(
      await checkBasemap(html, "raster_tiles", "https://r.example/{z}/{x}/{y}.png"),
    ).toMatchObject({ ok: false, error: "invalid_basemap" });
    const none = fetchers(() => undefined);
    expect(
      await checkBasemap(none, "raster_tiles", "https://r.example/{z}/{x}/{y}.png"),
    ).toMatchObject({ ok: false, error: "invalid_basemap" });
  });

  it("is unreachable when the tile cannot be fetched", async () => {
    const f = fetchers(() => undefined, fail("bad_status"));
    expect(
      await checkBasemap(f, "raster_tiles", "https://r.example/{z}/{x}/{y}.png"),
    ).toMatchObject({ ok: false, error: "basemap_unreachable" });
  });

  it("knows its placeholders", () => {
    expect(hasTilePlaceholders("https://a/{z}/{x}/{y}")).toBe(true);
    expect(hasTilePlaceholders("https://a/{z}/{x}/{-y}")).toBe(true);
    expect(hasTilePlaceholders("https://a/{z}/{y}")).toBe(false);
    expect(firstTileUrl("https://a/{z}/{x}/{-y}.png?k={z}")).toBe("https://a/0/0/0.png?k=0");
  });
});
