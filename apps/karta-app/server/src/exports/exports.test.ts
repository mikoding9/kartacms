import type { RowRule } from "@karta/job-types/row-rule";
import { describe, expect, it } from "vitest";
import type { CachedPermission } from "../catalog/cache.js";
import { contentDisposition } from "../storage/storage.js";
import { canExport, type ExportLayer, stillCovers } from "./access.js";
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

describe("export filters as a row rule (D-098, D-163)", () => {
  const AREA = { bbox: [10, 50, 11, 51] as [number, number, number, number] };
  const NAMED: RowRule = { attr: "name", op: "contains", value: "50%_off" };
  const box = bboxRule(AREA.bbox);

  it("is null without area or filter", () => {
    expect(exportFilterRule(LAYER, {})).toBeNull();
    expect(exportFilterRule(LAYER, { filter: null })).toBeNull();
  });

  it("turns the bbox into a closed polygon, beside the rule's own conditions", () => {
    expect(box).toEqual({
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
    });
    expect(exportFilterRule(LAYER, { area: AREA })).toEqual(box);
    expect(exportFilterRule(LAYER, { filter: NAMED })).toEqual(NAMED);
    expect(exportFilterRule(LAYER, { area: AREA, filter: NAMED })).toEqual({ all: [box, NAMED] });
    const open: RowRule = { attr: "open", op: "eq", value: true };
    expect(exportFilterRule(LAYER, { area: AREA, filter: { all: [NAMED, open] } })).toEqual({
      all: [box, NAMED, open],
    });
    // "Match any" stays one condition: the area always holds.
    expect(exportFilterRule(LAYER, { area: AREA, filter: { any: [NAMED, open] } })).toEqual({
      all: [box, { any: [NAMED, open] }],
    });
  });

  it("refuses a rule that only the area takes over the limits, saying so", () => {
    const filter = { all: Array.from({ length: 50 }, () => NAMED) };
    expect(exportFilterRule(LAYER, { filter })).toEqual(filter);
    expect(() => exportFilterRule(LAYER, { area: AREA, filter })).toThrow(/and the area together/);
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
    expect(refused({ filter: { attr: "nope", op: "eq", value: "x" } })).toBe("attr");
    expect(refused({ filter: { attr: "geom", op: "is_null" } })).toBe("attr");
    expect(refused({ filter: { attr: "pop", op: "eq", value: "many" } })).toBe("value");
    expect(refused({ filter: { attr: "tags", op: "eq", value: "a" } })).toBe("op");
    // A path is the caller's, also with an area.
    expect(
      refused({
        area: AREA,
        filter: { any: [NAMED, { attr: "pop", op: "contains", value: "1" }] },
      }),
    ).toBe("any[1].op");
    // What only a request filter may use is no rule.
    expect(refused({ filter: { attr: "name", op: "like", pattern: "a%" } })).not.toBe("accepted");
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
    mode: "live",
    ...over,
  });
  const snapshot = (permission?: Partial<CachedPermission>) => ({
    permissionsByTeam: new Map(
      permission
        ? [
            [
              "viewers",
              new Map([
                [
                  "L",
                  {
                    id: "p",
                    rowFilter: null,
                    export: false,
                    write: false,
                    manage: false,
                    ...permission,
                  },
                ],
              ]),
            ],
          ]
        : [],
    ),
  });
  const viewer = { isAdmin: false, teams: [{ id: "viewers" }] };
  const admin = { isAdmin: true, teams: [] };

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

  it("needs read and export in one team, and carries its read rule", () => {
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

describe("stillCovers (D-113, D-166)", () => {
  const is = (value: string): RowRule => ({ attr: "region", op: "eq", value });
  const [WEST, EAST, NORTH] = [is("West"), is("East"), is("North")];
  const any = (...rules: RowRule[]) => ({ any: rules }) as RowRule;

  it.each<[string, RowRule | null, RowRule | null, boolean]>([
    ["the same rule", WEST, { value: "West", op: "eq", attr: "region" } as RowRule, true],
    ["the whole layer now", WEST, null, true],
    ["the whole layer then and now", null, null, true],
    ["one more rule", WEST, any(EAST, WEST), true],
    ["one more rule in a union", any(EAST, WEST), any(EAST, NORTH, WEST), true],
    [
      "a team's own list of rules inside a union",
      any(EAST, WEST),
      any(any(WEST, EAST), NORTH),
      true,
    ],
    ["a rule where there was none", null, WEST, false],
    ["another rule", WEST, EAST, false],
    ["one rule of the union gone", any(EAST, WEST), WEST, false],
    ["one rule of the union replaced", any(EAST, WEST), any(NORTH, WEST), false],
    ["a narrower rule", WEST, { all: [WEST, EAST] } as RowRule, false],
    ["a union inside an all", WEST, { all: [any(WEST, EAST)] } as RowRule, false],
  ])("%s", (_, stored, current, covered) => {
    expect(stillCovers(stored, current)).toBe(covered);
  });
});
