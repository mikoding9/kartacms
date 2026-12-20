import { describe, expect, it } from "vitest";
import { createTransformRequest, isKartaUrl } from "./transformRequest.ts";

const origin = window.location.origin;

describe("createTransformRequest", () => {
  const transform = createTransformRequest(() => "tok");

  it("adds the bearer token to same-origin /ogc and /pub URLs", () => {
    for (const url of [
      `${origin}/ogc/collections/roads/tiles/WebMercatorQuad/1/2/3`,
      `${origin}/pub/layers/roads/style.json?basemap=none`,
      "/pub/layers/roads/style.json",
      "/ogc/collections/roads/tiles/WebMercatorQuad/0/0/0",
    ]) {
      expect(transform(url, "Tile")).toEqual({ url, headers: { Authorization: "Bearer tok" } });
    }
  });

  it("never sends the token to other origins", () => {
    for (const url of [
      "https://tiles.openfreemap.org/styles/liberty",
      "https://tiles.openfreemap.org/ogc/collections/x/tiles/1/2/3",
      "http://localhost:9999/ogc/collections/roads/tiles/WebMercatorQuad/1/2/3",
      "//evil.example/pub/layers/roads/style.json",
    ]) {
      expect(transform(url, "Tile")).toBeUndefined();
    }
  });

  it("does not touch /api or other same-origin paths", () => {
    expect(transform("/api/tile-tokens", "Unknown")).toBeUndefined();
    expect(transform(`${origin}/ogcx/foo`, "Unknown")).toBeUndefined();
    expect(transform(`${origin}/`, "Unknown")).toBeUndefined();
  });

  it("sends nothing while there is no token", () => {
    const none = createTransformRequest(() => undefined);
    expect(none("/pub/layers/roads/style.json", "Style")).toBeUndefined();
  });

  it("reads the token at request time", () => {
    let token = "a";
    const live = createTransformRequest(() => token);
    expect(live("/ogc/x/", "Tile")).toMatchObject({ headers: { Authorization: "Bearer a" } });
    token = "b";
    expect(live("/ogc/x/", "Tile")).toMatchObject({ headers: { Authorization: "Bearer b" } });
  });
});

describe("isKartaUrl", () => {
  it("rejects unparsable URLs", () => {
    expect(isKartaUrl("http://[::1", origin)).toBe(false);
  });
});
