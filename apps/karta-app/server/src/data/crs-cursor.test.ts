import { describe, expect, it } from "vitest";
import { CRS84, epsgUri, featureCrs, parseCrs, parseExtraCrsList } from "./crs.js";
import { decodeCursor, encodeCursor } from "./cursor.js";

describe("parseCrs (D-088)", () => {
  it("reads CRS84 as longitude first and EPSG:4326 as latitude first", () => {
    expect(parseCrs(CRS84)).toEqual({ srid: 4326, latLon: false });
    expect(parseCrs("[OGC:CRS84]")).toEqual({ srid: 4326, latLon: false });
    expect(parseCrs(epsgUri(4326))).toEqual({ srid: 4326, latLon: true });
    expect(parseCrs("[EPSG:4326]")).toEqual({ srid: 4326, latLon: true });
  });

  it("reads projected systems in their own order", () => {
    expect(parseCrs("http://www.opengis.net/def/crs/EPSG/0/3857")).toEqual({
      srid: 3857,
      latLon: false,
    });
    expect(parseCrs("[EPSG:32748]")?.srid).toBe(32748);
  });

  it("refuses anything else", () => {
    for (const bad of [
      "",
      "EPSG:4326",
      "urn:ogc:def:crs:EPSG::4326",
      "http://www.opengis.net/def/crs/EPSG/0/",
      "http://www.opengis.net/def/crs/EPSG/0/0",
      "http://www.opengis.net/def/crs/EPSG/0/4326x",
      "https://www.opengis.net/def/crs/EPSG/0/4326",
      "[EPSG:-1]",
    ]) {
      expect(parseCrs(bad), bad).toBeUndefined();
    }
  });

  it("lists a collection's CRSs in order, without duplicates", () => {
    expect(featureCrs({ srid: 32748 }, [2154, 3857])).toEqual([
      CRS84,
      epsgUri(4326),
      epsgUri(3857),
      epsgUri(32748),
      epsgUri(2154),
    ]);
    expect(featureCrs({ srid: 4326 }, [])).toEqual([CRS84, epsgUri(4326), epsgUri(3857)]);
  });

  it("parses the extra CRS setting", () => {
    expect(parseExtraCrsList("")).toEqual([]);
    expect(parseExtraCrsList(" 2154, EPSG:25832 ,2154,")).toEqual([2154, 25832]);
    expect(() => parseExtraCrsList("2154,lambert")).toThrow(/"lambert" is not an EPSG code/);
  });
});

describe("cursors (D-089)", () => {
  it("refuses a NUL in a text key: PostgreSQL text holds none", () => {
    expect(decodeCursor(encodeCursor({ k: "a\0", d: "next" }))).toBeUndefined();
  });

  it("round-trips keyset and offset cursors", () => {
    for (const cursor of [
      { k: 42, d: "next" as const },
      { k: "a/b c", d: "prev" as const },
      { k: "9223372036854775807", d: "next" as const },
      { o: 0 },
      { o: 100 },
      { s: "-name", v: "a\nb", k: "7" },
      { s: "name", v: null, k: "x" },
      { s: "name", v: "", k: "x" },
      // The longest there is: 1,000 characters each, escaped or outside the BMP.
      { s: "-n", v: "\u0001".repeat(1000), k: "😀".repeat(1000) },
    ]) {
      const text = encodeCursor(cursor);
      expect(text).toMatch(/^[A-Za-z0-9_-]+$/);
      expect(decodeCursor(text)).toEqual(cursor);
    }
  });

  it("returns undefined for anything malformed", () => {
    const enc = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64url");
    for (const bad of [
      "",
      "not base64!",
      Buffer.from("not json").toString("base64url"),
      enc([1]),
      enc(null),
      enc({ o: -1 }),
      enc({ o: 1.5 }),
      enc({ o: "1" }),
      enc({ k: 1 }),
      enc({ k: 1, d: "up" }),
      enc({ k: true, d: "next" }),
      enc({ k: 1, d: "next", o: 1 }),
      enc({ k: "x".repeat(1001), d: "next" }),
      enc({ s: "n", v: "x".repeat(1001), k: "1" }),
      enc({ s: "n", v: "😀".repeat(1001), k: "1" }),
      enc({ s: "n", v: 1, k: "1" }),
      enc({ s: "n", v: "1", k: 1 }),
      enc({ s: 1, v: "1", k: "1" }),
      enc({ s: "n", v: "a\0b", k: "1" }),
      enc({ s: "n", k: "1" }),
      enc({ s: "n", v: "1", k: "1", d: "next" }),
    ]) {
      expect(decodeCursor(bad), bad).toBeUndefined();
    }
  });
});
