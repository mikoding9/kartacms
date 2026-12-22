import type { RowRule } from "@karta/job-types/row-rule";
import { describe, expect, it } from "vitest";
import type { CachedPermission } from "../catalog/cache.js";
import { contentDisposition } from "../storage/storage.js";
import { canExport, type ExportLayer } from "./access.js";
import { bboxRule, ExportFilterError, exportFilterRule } from "./filters.js";
import { exportFilename } from "./service.js";

const LAYER = {
  attributes: [
    { name: "id", type: "integer" },
    { name: "name", type: "text" },
    { name: "pop", type: "bigint" },
    { name: "open", type: "boolean" },
    { name: "day", type: "date" },
    { name: "tags", type: "text[]" },
  ],
  geometryColumn: "geom",
};

describe("export filters as a row rule (D-098)", () => {
  it("is null without area or filters", () => {
    expect(exportFilterRule(LAYER, {})).toBeNull();
    expect(exportFilterRule(LAYER, { filters: [] })).toBeNull();
  });

  it("turns the bbox into a closed polygon and the filters into eq and contains, with all", () => {
    const rule = exportFilterRule(LAYER, {
      area: { bbox: [10, 50, 11, 51] },
      filters: [
        { attribute: "name", op: "contains", value: "50%_off" },
        { attribute: "pop", op: "eq", value: "42" },
        { attribute: "open", op: "eq", value: "true" },
        { attribute: "day", op: "eq", value: " 2024-01-15 " },
      ],
    });
    expect(rule).toEqual({
      all: [
        {
          op: "intersects",
          geometry: {
            type: "Polygon",
            coordinates: [
              [
                [10, 50],
                [11, 50],
                [11, 51],
                [10, 51],
                [10, 50],
              ],
            ],
          },
        },
        { attr: "name", op: "contains", value: "50%_off" },
        { attr: "pop", op: "eq", value: 42 },
        { attr: "open", op: "eq", value: true },
        { attr: "day", op: "eq", value: "2024-01-15" },
      ],
    });
  });

  it("splits a box across the antimeridian into two", () => {
    const rule = bboxRule([170, -10, -170, 10]) as Extract<RowRule, { op: "intersects" }>;
    expect(rule.geometry.type).toBe("MultiPolygon");
    expect(rule.geometry.coordinates).toHaveLength(2);
  });

  it("refuses a bad box, unknown attributes and values that do not fit", () => {
    const refused = (input: Parameters<typeof exportFilterRule>[1]) => {
      try {
        exportFilterRule(LAYER, input);
        return "accepted";
      } catch (e) {
        if (!(e instanceof ExportFilterError)) throw e;
        return e.errors[0]?.path ?? "bbox";
      }
    };
    expect(refused({ area: { bbox: [10, 51, 11, 50] } })).toBe("bbox");
    expect(refused({ area: { bbox: [10, 50, 200, 51] } })).toBe("bbox");
    expect(refused({ area: { bbox: [10, -91, 11, 50] } })).toBe("bbox");
    expect(refused({ filters: [{ attribute: "nope", op: "eq", value: "x" }] })).toBe("all[0].attr");
    expect(refused({ filters: [{ attribute: "geom", op: "eq", value: "x" }] })).toBe("all[0].attr");
    expect(refused({ filters: [{ attribute: "pop", op: "eq", value: "many" }] })).toBe(
      "all[0].value",
    );
    expect(refused({ filters: [{ attribute: "pop", op: "contains", value: "1" }] })).toBe(
      "all[0].op",
    );
    expect(refused({ filters: [{ attribute: "tags", op: "eq", value: "a" }] })).toBe("all[0].op");
  });
});

describe("canExport (D-099)", () => {
  const RULE: RowRule = { attr: "name", op: "eq", value: "a" };
  const layer = (over: Partial<ExportLayer> = {}): ExportLayer => ({
    id: "L",
    kind: "vector",
    sourceType: "postgis_table",
    visibility: "private",
    sourceSchema: "s",
    sourceTable: "t",
    geometryColumn: "geom",
    srid: 4326,
    ...over,
  });
  const snapshot = (permission?: Partial<CachedPermission>) => ({
    permissionsByRole: new Map(
      permission
        ? [
            [
              "viewer",
              new Map([
                ["L", { id: "p", rowFilter: null, export: false, write: false, ...permission }],
              ]),
            ],
          ]
        : [],
    ),
  });
  const viewer = { roleId: "viewer", isAdmin: false };
  const admin = { roleId: "admin", isAdmin: true };

  it("refuses remote, raster and tableless layers to everyone", () => {
    for (const l of [
      layer({ sourceType: "remote" }),
      layer({ kind: "raster" }),
      layer({ sourceTable: null }),
      layer({ geometryColumn: null }),
    ]) {
      expect(canExport(admin, l, snapshot())).toEqual({ ok: false, reason: "not_exportable" });
    }
  });

  it("lets admins export whole, and anyone a public layer", () => {
    expect(canExport(admin, layer(), snapshot())).toEqual({ ok: true, rule: null });
    expect(canExport(viewer, layer({ visibility: "public" }), snapshot())).toEqual({
      ok: true,
      rule: null,
    });
  });

  it("needs read and export, and carries the read rule in every mode", () => {
    expect(canExport(viewer, layer(), snapshot())).toEqual({ ok: false, reason: "not_allowed" });
    expect(canExport(viewer, layer(), snapshot({ rowFilter: RULE }))).toEqual({
      ok: false,
      reason: "not_allowed",
    });
    expect(canExport(viewer, layer(), snapshot({ export: true }))).toEqual({
      ok: true,
      rule: null,
    });
    expect(canExport(viewer, layer(), snapshot({ export: true, rowFilter: RULE }))).toEqual({
      ok: true,
      rule: RULE,
    });
    expect(canExport(viewer, layer(), snapshot({ export: true, rowFilter: "invalid" }))).toEqual({
      ok: false,
      reason: "not_allowed",
    });
  });
});

describe("export file names", () => {
  it("is <slug>-<YYYYMMDD>.<ext>, the date in UTC", () => {
    const at = new Date("2026-03-04T23:30:00-05:00");
    expect(exportFilename("roads", "gpkg", at)).toBe("roads-20260305.gpkg");
    expect(exportFilename("roads", "shapefile", at)).toBe("roads-20260305.zip");
    expect(exportFilename("roads", "flatgeobuf", at)).toBe("roads-20260305.fgb");
  });

  it("names the file in the signed URL's content disposition, safely", () => {
    expect(contentDisposition("roads-20260305.gpkg")).toBe(
      `attachment; filename="roads-20260305.gpkg"; filename*=UTF-8''roads-20260305.gpkg`,
    );
    expect(contentDisposition('Straßen "neu"\n(1).zip')).toBe(
      `attachment; filename="Stra_en _neu__(1).zip"; filename*=UTF-8''Stra%C3%9Fen%20%22neu%22_%281%29.zip`,
    );
    expect(contentDisposition("../x/y.csv")).toBe(
      `attachment; filename=".._x_y.csv"; filename*=UTF-8''.._x_y.csv`,
    );
  });
});
