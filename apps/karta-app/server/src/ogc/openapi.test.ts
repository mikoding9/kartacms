import { describe, expect, it } from "vitest";
import { openApiDocument } from "./openapi.js";

const BASE = "http://localhost:8787/ogc";
const doc = openApiDocument(BASE) as {
  openapi: string;
  servers: { url: string }[];
  paths: Record<string, Record<string, { operationId?: string; parameters?: { $ref: string }[] }>>;
  components: { parameters: Record<string, { name: string; in: string }> };
};

const PATHS = [
  "/",
  "/api",
  "/conformance",
  "/tileMatrixSets",
  "/tileMatrixSets/{tileMatrixSetId}",
  "/collections",
  "/collections/{collectionId}",
  "/collections/{collectionId}/tiles",
  "/collections/{collectionId}/tiles/{tileMatrixSetId}",
  "/collections/{collectionId}/styles",
  "/collections/{collectionId}/styles/{styleId}",
  "/collections/{collectionId}/items",
  "/collections/{collectionId}/items/{featureId}",
  "/collections/{collectionId}/queryables",
  "/collections/{collectionId}/tiles/{tileMatrixSetId}/{tileMatrix}/{tileRow}/{tileCol}",
  "/collections/{collectionId}/map/tiles",
  "/collections/{collectionId}/map/tiles/{tileMatrixSetId}",
  "/collections/{collectionId}/map/tiles/{tileMatrixSetId}/{tileMatrix}/{tileRow}/{tileCol}",
];

describe("openApiDocument", () => {
  it("is OpenAPI 3.0 and points its server at the base URL", () => {
    expect(doc.openapi).toMatch(/^3\.0\./);
    expect(doc.servers[0]?.url).toBe(BASE);
  });

  it("describes every /ogc path with a GET", () => {
    for (const path of PATHS) expect(doc.paths[path]?.get, path).toBeDefined();
    expect(Object.keys(doc.paths).sort()).toEqual([...PATHS].sort());
  });

  it("says for every address of a collection that a public map opens it with ?map= (D-071)", () => {
    for (const path of PATHS.filter((p) => p.startsWith("/collections/{collectionId}"))) {
      const refs = (doc.paths[path]?.get?.parameters ?? []).map((p) => p.$ref);
      expect(refs, path).toContain("#/components/parameters/map");
    }
  });

  it("has unique operationIds, and the tile operation contains .getTile (/req/oas30/operation-id)", () => {
    const ids = Object.values(doc.paths).map((p) => p.get?.operationId);
    expect(ids.every((id) => typeof id === "string")).toBe(true);
    expect(new Set(ids).size).toBe(ids.length);
    const tilePath = PATHS[PATHS.length - 1] as string;
    expect(doc.paths[tilePath]?.get?.operationId).toContain(".getTile");
  });

  it("declares every path template variable as a path parameter, and every $ref resolves", () => {
    const resolve = (ref: string): unknown =>
      ref
        .replace(/^#\//, "")
        .split("/")
        .reduce<unknown>((node, key) => (node as Record<string, unknown> | undefined)?.[key], doc);
    for (const path of PATHS) {
      const refs = (doc.paths[path]?.get?.parameters ?? []).map((p) => p.$ref);
      const params = refs.map((r) => resolve(r) as { name: string; in: string });
      for (const variable of path.match(/\{(\w+)\}/g) ?? []) {
        const name = variable.slice(1, -1);
        expect(
          params.some((p) => p?.name === name && p.in === "path"),
          `${path} declares ${name}`,
        ).toBe(true);
      }
    }
    const allRefs = JSON.stringify(doc).match(/"\$ref":"([^"]+)"/g) ?? [];
    for (const r of allRefs) {
      const target = r.slice('"$ref":"'.length, -1);
      expect(resolve(target), target).toBeDefined();
    }
  });

  it("describes the Features parameters and responses (D-088)", () => {
    const params = doc.components.parameters;
    const names = (path: string) =>
      (doc.paths[path]?.get?.parameters ?? []).map(
        (p) => params[p.$ref.split("/").at(-1) ?? ""]?.name,
      );
    expect(names("/collections/{collectionId}/items")).toEqual(
      expect.arrayContaining(["limit", "bbox", "bbox-crs", "datetime", "crs", "cursor", "f"]),
    );
    expect(names("/collections/{collectionId}/items/{featureId}")).toEqual(
      expect.arrayContaining(["featureId", "crs"]),
    );
    // Part 3 (D-162): the languages served, and the default.
    expect(names("/collections/{collectionId}/items")).toEqual(
      expect.arrayContaining(["filter", "filter-lang", "filter-crs"]),
    );
    expect(params["filter-lang"]).toMatchObject({
      schema: { enum: ["cql2-text", "cql2-json"], default: "cql2-text" },
    });
    // /req/core/fc-bbox-definition, as the conformance suite checks it.
    expect(params.bbox).toMatchObject({
      in: "query",
      required: false,
      style: "form",
      explode: false,
      schema: { type: "array", minItems: 4, maxItems: 6, items: { type: "number" } },
    });
    const schemas = (doc as unknown as { components: { schemas: Record<string, unknown> } })
      .components.schemas;
    for (const s of ["featureCollectionGeoJSON", "featureGeoJSON", "exception"]) {
      expect(schemas[s], s).toBeDefined();
    }
  });

  it("gives the configured limit maximum (D-088)", () => {
    const limit = (d: Record<string, unknown>) =>
      (d as typeof doc).components.parameters.limit as unknown as { schema: object };
    expect(limit(doc).schema).toMatchObject({ minimum: 1, maximum: 10000, default: 10 });
    expect(limit(openApiDocument(BASE, { maxLimit: 5 })).schema).toMatchObject({
      maximum: 5,
      default: 5,
    });
  });

  it("is plain JSON", () => {
    expect(JSON.parse(JSON.stringify(doc))).toEqual(doc);
  });
});
