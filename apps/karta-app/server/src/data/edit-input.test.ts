import { describe, expect, it } from "vitest";
import { permissionsByTeam } from "../catalog/cache.js";
import { ApiError } from "../errors.js";
import {
  checkGeoJson,
  checkProperties,
  fitGeometry,
  invalidValue,
  maxLength,
  parseIfMatch,
  typePhrase,
} from "./edit-input.js";
import { structuralEditBlock } from "./editable.js";

/** The ApiError a call throws. */
function thrown(f: () => unknown): ApiError {
  try {
    f();
  } catch (e) {
    if (e instanceof ApiError) return e;
    throw e;
  }
  throw new Error("did not throw");
}

describe("checkGeoJson", () => {
  it("accepts every geometry type with positions of 2 to 4 numbers", () => {
    for (const g of [
      { type: "Point", coordinates: [1, 2] },
      { type: "Point", coordinates: [1, 2, 3] },
      { type: "MultiPoint", coordinates: [[1, 2]] },
      {
        type: "LineString",
        coordinates: [
          [0, 0],
          [1, 1],
        ],
      },
      {
        type: "MultiLineString",
        coordinates: [
          [
            [0, 0],
            [1, 1],
          ],
        ],
      },
      {
        type: "Polygon",
        coordinates: [
          [
            [0, 0],
            [1, 0],
            [1, 1],
            [0, 0],
          ],
        ],
      },
      {
        type: "MultiPolygon",
        coordinates: [
          [
            [
              [0, 0],
              [1, 0],
              [1, 1],
              [0, 0],
            ],
          ],
        ],
      },
      { type: "GeometryCollection", geometries: [{ type: "Point", coordinates: [0, 0] }] },
    ]) {
      expect(checkGeoJson(g)).toBe(g);
    }
  });

  it("refuses shapes, types and coordinates out of range, with a reason", () => {
    const reason = (g: unknown) => thrown(() => checkGeoJson(g)).details?.reason;
    expect(thrown(() => checkGeoJson("x")).code).toBe("invalid_geometry");
    expect(reason({ type: "Circle", coordinates: [0, 0] })).toMatch(/not a GeoJSON geometry type/);
    expect(reason({ type: "Point", coordinates: [[0, 0]] })).toMatch(/position/);
    expect(reason({ type: "Point", coordinates: ["a", 0] })).toBe("Coordinates must be numbers.");
    expect(reason({ type: "LineString", coordinates: [] })).toBe(
      "The geometry has no coordinates.",
    );
    expect(reason({ type: "Point", coordinates: [181, 0] })).toBe(
      "The coordinate [181, 0] is outside longitude ±180 and latitude ±90 (WGS84).",
    );
    expect(reason({ type: "Point", coordinates: [0, -91] })).toMatch(/outside/);
    expect(
      reason({
        type: "GeometryCollection",
        geometries: [{ type: "GeometryCollection", geometries: [] }],
      }),
    ).toMatch(/cannot hold another/);
  });
});

describe("fitGeometry", () => {
  const point = { type: "Point", coordinates: [0, 0] };
  const line = {
    type: "LineString",
    coordinates: [
      [0, 0],
      [1, 1],
    ],
  };
  const multiPoint = (n: number) => ({
    type: "MultiPoint",
    coordinates: Array.from({ length: n }, () => [0, 0]),
  });

  it("matches the family, and makes single and Multi fit the column", () => {
    expect(fitGeometry(point, { type: "POINT", dims: 2 })).toEqual({
      multi: false,
      single: false,
      dims: "2d",
    });
    expect(fitGeometry(point, { type: "MULTIPOINT", dims: 2 }).multi).toBe(true);
    expect(fitGeometry(multiPoint(1), { type: "POINT", dims: 2 }).single).toBe(true);
    expect(thrown(() => fitGeometry(multiPoint(2), { type: "POINT", dims: 2 })).details).toEqual({
      reason: "This layer holds single points; the geometry is a MultiPoint of 2 parts.",
    });
    expect(thrown(() => fitGeometry(line, { type: "POINT", dims: 2 })).details?.reason).toBe(
      "This layer holds points; the geometry is a LineString.",
    );
    expect(
      thrown(() => fitGeometry(point, { type: "MULTIPOLYGON", dims: 2 })).details?.reason,
    ).toBe("This layer holds polygons; the geometry is a Point.");
  });

  it("lets a Geometry column take any, and keeps the column's dimensions", () => {
    expect(fitGeometry(line, { type: "GEOMETRY", dims: 2 })).toEqual({
      multi: false,
      single: false,
      dims: "2d",
    });
    expect(fitGeometry(point, { type: "POINT", dims: 3 }).dims).toBe("3dz");
    expect(fitGeometry(point, { type: "POINTM", dims: 3 }).dims).toBe("3dm");
    expect(fitGeometry(point, { type: "POINT", dims: 4 }).dims).toBe("4d");
    const collection = { type: "GeometryCollection", geometries: [point] };
    expect(fitGeometry(collection, { type: "GEOMETRYCOLLECTION", dims: 2 }).multi).toBe(false);
    expect(thrown(() => fitGeometry(collection, { type: "POINT", dims: 2 })).code).toBe(
      "invalid_geometry",
    );
  });
});

describe("checkProperties", () => {
  const layer = {
    attributes: [
      { name: "karta_fid", type: "bigint" },
      { name: "name", type: "text" },
      { name: "geom", type: "geometry(Point,4326)" },
    ],
    geometryColumn: "geom",
  };
  it("refuses unknown attributes, the feature id and the geometry column", () => {
    expect(() => checkProperties({ name: "x" }, layer, "karta_fid")).not.toThrow();
    expect(thrown(() => checkProperties({ colour: 1 }, layer, "karta_fid")).message).toBe(
      "The layer has no field “colour”. Its fields may have changed: reload the page.",
    );
    expect(thrown(() => checkProperties({ karta_fid: 1 }, layer, "karta_fid")).message).toBe(
      "karta_fid cannot be changed.",
    );
    expect(thrown(() => checkProperties({ geom: null }, layer, "karta_fid")).code).toBe(
      "invalid_body",
    );
  });
});

describe("values", () => {
  it("says what a type takes", () => {
    expect(typePhrase("integer")).toBe("an integer");
    expect(typePhrase("bigint")).toBe("an integer");
    expect(typePhrase("numeric(10,2)")).toBe("a number");
    expect(typePhrase("double precision")).toBe("a number");
    expect(typePhrase("boolean")).toBe("true or false");
    expect(typePhrase("date")).toMatch(/^a date,/);
    expect(typePhrase("timestamp with time zone")).toMatch(/^a date and time/);
    expect(typePhrase("text[]")).toBe("a list");
    expect(typePhrase("uuid")).toBe("a UUID");
    expect(typePhrase("inet")).toBe("a value of type inet");
    expect(maxLength("character varying(12)")).toBe(12);
    expect(maxLength("text")).toBeUndefined();
  });

  it("names the attribute in the 400", () => {
    const e = invalidValue({ name: "capacity", type: "integer" }, "22P02");
    expect(e.status).toBe(400);
    expect(e.code).toBe("invalid_value");
    expect(e.message).toBe("capacity must be an integer.");
    expect(e.details).toEqual({ attribute: "capacity" });
    expect(invalidValue({ name: "code", type: "character varying(5)" }, "22001").message).toBe(
      "code must be at most 5 characters.",
    );
    expect(invalidValue({ name: "n", type: "smallint" }, "22003").message).toMatch(
      /^n is out of range/,
    );
  });
});

describe("parseIfMatch", () => {
  it("takes the etag quoted or not, weak or not", () => {
    expect(parseIfMatch(undefined)).toBeUndefined();
    expect(parseIfMatch("")).toBeUndefined();
    expect(parseIfMatch('""')).toBeUndefined();
    expect(parseIfMatch("abc")).toBe("abc");
    expect(parseIfMatch(' "abc" ')).toBe("abc");
    expect(parseIfMatch('W/"abc"')).toBe("abc");
  });
});

describe("structuralEditBlock", () => {
  const upload = {
    kind: "vector" as const,
    sourceType: "upload" as const,
    sourceSchema: "karta_data",
    sourceTable: "t",
    geometryColumn: "geom",
    srid: 4326,
    featureIdColumn: null,
    primaryKey: "karta_fid",
    attributes: [{ name: "karta_fid", type: "bigint" }],
  };
  it("allows upload tables with a feature id only", () => {
    expect(structuralEditBlock(upload, "karta_data")).toBeNull();
    expect(structuralEditBlock(upload, "other")).toBe("not_upload");
    expect(
      structuralEditBlock(
        { ...upload, sourceType: "postgis_table", sourceSchema: "city" },
        "karta_data",
      ),
    ).toBe("not_upload");
    expect(structuralEditBlock({ ...upload, sourceType: "remote" }, "karta_data")).toBe(
      "not_upload",
    );
    expect(structuralEditBlock({ ...upload, kind: "raster" }, "karta_data")).toBe("not_upload");
    expect(structuralEditBlock({ ...upload, primaryKey: null }, "karta_data")).toBe(
      "no_feature_id",
    );
  });
});

describe("permissionsByTeam and write", () => {
  it("marks the read row with write, and ignores a write row without read", () => {
    const layers = new Map([
      ["L", { attributes: [] }],
      ["M", { attributes: [] }],
    ]);
    const byTeam = permissionsByTeam(
      [
        { id: "r", teamId: "T", layerId: "L", rowFilter: null, action: "read" },
        { id: "w", teamId: "T", layerId: "L", rowFilter: null, action: "write" },
        { id: "w2", teamId: "T", layerId: "M", rowFilter: null, action: "write" },
      ],
      layers,
    );
    expect(byTeam.get("T")?.get("L")).toEqual({
      id: "r",
      rowFilter: null,
      export: false,
      write: true,
      manage: false,
    });
    expect(byTeam.get("T")?.has("M")).toBe(false);
  });
});
