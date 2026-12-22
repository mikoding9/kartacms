import { describe, expect, it } from "vitest";
import { OutboundError } from "../net/types.js";
import {
  createGeocoder,
  GeocoderError,
  geocoderRequestUrl,
  placesFromGeoJson,
  preferredLanguage,
} from "./geocoder.js";

const point = (lon: number, lat: number) => ({ type: "Point", coordinates: [lon, lat] });

describe("placesFromGeoJson (D-135)", () => {
  it("reads Nominatim's format=geojson", () => {
    expect(
      placesFromGeoJson({
        type: "FeatureCollection",
        features: [
          {
            type: "Feature",
            bbox: [13.08, 52.33, 13.76, 52.67],
            geometry: point(13.38, 52.51),
            properties: { display_name: "Berlin, Deutschland" },
          },
        ],
      }),
    ).toEqual([
      { label: "Berlin, Deutschland", point: [13.38, 52.51], bbox: [13.08, 52.33, 13.76, 52.67] },
    ]);
  });

  it("reads Photon, building the label and turning its extent around", () => {
    expect(
      placesFromGeoJson({
        features: [
          {
            geometry: point(13.38, 52.51),
            properties: {
              name: "Berlin",
              city: "Berlin",
              country: "Germany",
              extent: [13.08, 52.67, 13.76, 52.33],
            },
          },
          {
            geometry: point(2.29, 48.86),
            properties: { street: "Avenue Gustave Eiffel", housenumber: "5", city: "Paris" },
          },
        ],
      }),
    ).toEqual([
      { label: "Berlin, Germany", point: [13.38, 52.51], bbox: [13.08, 52.33, 13.76, 52.67] },
      { label: "Avenue Gustave Eiffel 5, Paris", point: [2.29, 48.86], bbox: null },
    ]);
  });

  it("reads Pelias's label, and skips features without a point or a label", () => {
    expect(
      placesFromGeoJson({
        features: [
          {
            geometry: point(-0.12, 51.5),
            properties: { label: "London, England, United Kingdom" },
          },
          { geometry: { type: "Polygon", coordinates: [] }, properties: { label: "Area" } },
          { geometry: point(200, 10), properties: { label: "Off the globe" } },
          { geometry: point(1, 1), properties: {} },
          "nonsense",
        ],
      }),
    ).toEqual([{ label: "London, England, United Kingdom", point: [-0.12, 51.5], bbox: null }]);
  });

  it("refuses anything but a FeatureCollection", () => {
    expect(() => placesFromGeoJson([{ lat: "1", lon: "2" }])).toThrow(GeocoderError);
  });
});

describe("the request", () => {
  it("fills the template with the encoded query and language", () => {
    expect(
      geocoderRequestUrl(
        "https://geo.example/search?format=geojson&q={query}&lang={lang}",
        "Rue & Co",
        "fr",
      ),
    ).toBe("https://geo.example/search?format=geojson&q=Rue%20%26%20Co&lang=fr");
  });

  it("takes the primary language of Accept-Language", () => {
    expect(preferredLanguage("de-DE,de;q=0.9")).toBe("de");
    expect(preferredLanguage("*")).toBe("en");
    expect(preferredLanguage(undefined)).toBe("en");
  });
});

describe("createGeocoder", () => {
  const answer = { features: [{ geometry: point(1, 2), properties: { label: "Somewhere" } }] };

  it("caches answers for a while, per query and language", async () => {
    let t = 0;
    const urls: string[] = [];
    const geocoder = createGeocoder({
      template: "https://geo.example/?q={query}&lang={lang}",
      fetcher: {
        fetchJson: async (url) => {
          urls.push(url);
          return { url, json: answer };
        },
      },
      ttlMs: 1000,
      now: () => t,
    });
    await geocoder.search("Somewhere", "en");
    await geocoder.search("somewhere", "en");
    await geocoder.search("somewhere", "de");
    t = 1001;
    await geocoder.search("somewhere", "en");
    expect(urls).toEqual([
      "https://geo.example/?q=Somewhere&lang=en",
      "https://geo.example/?q=somewhere&lang=de",
      "https://geo.example/?q=somewhere&lang=en",
    ]);
  });

  it("reports an unreachable geocoder as a GeocoderError", async () => {
    const geocoder = createGeocoder({
      template: "https://geo.example/?q={query}",
      fetcher: {
        fetchJson: async () => {
          throw new OutboundError("timeout", "slow");
        },
      },
    });
    await expect(geocoder.search("x y", "en")).rejects.toThrow(/could not be reached \(timeout\)/);
  });
});
