import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { MapFilterLayer } from "@karta/job-types/map-filter";
import { describe, expect, it } from "vitest";
import type { StyleSpec } from "../api/types.ts";
import { deriveLegend, readLegendSettings } from "../legend/derive.ts";
import { LEGEND_KEY } from "./legendSettings.ts";
import { type GeometryFamily, modelToSpec, visualState } from "./model.ts";

interface Case {
  name: string;
  family: GeometryFamily;
  /** The loaded table's columns. */
  columns: { name: string; type: string }[];
  /** What the worker makes of the QML; null for the starting style. */
  spec: StyleSpec | null;
}

// As in drawings.test.ts: the image's build has no such file to type-check against.
const cases = JSON.parse(
  readFileSync(
    join(import.meta.dirname, "../../../../../packages/schemas/rules/fixtures/qgis_styles.json"),
    "utf8",
  ),
) as Case[];

/** As the API gives them. */
const json = (value: unknown): unknown => JSON.parse(JSON.stringify(value));

describe("the styles the worker writes from QGIS (D-282)", () => {
  const written = cases.flatMap(({ spec, ...rest }) => (spec ? [{ ...rest, spec }] : []));

  it("has cases to read", () => {
    expect(written.length).toBeGreaterThan(0);
  });

  it.each(written)(
    "open in the form, which writes the same: $name",
    ({ family, columns, spec }) => {
      const layer: MapFilterLayer = {
        kind: "vector",
        sourceType: "upload",
        primaryKey: "id",
        attributes: columns,
      };
      const state = visualState(spec, family, undefined, layer);
      if (state.kind !== "model") throw new Error("The form can't read this style.");
      // Its own model, not one guessed from the layers.
      expect(state.inferred).toBe(false);
      expect(json(modelToSpec(state.model, family, spec.metadata, layer))).toEqual(spec);
    },
  );

  it.each(written.filter(({ spec }) => spec.metadata?.[LEGEND_KEY]))(
    "name rows that the legend has: $name",
    ({ spec }) => {
      const settings = readLegendSettings(spec.metadata?.[LEGEND_KEY]);
      const rows = deriveLegend({ layers: spec.layers, settings, locale: "en" })?.blocks.flatMap(
        (block) => (block.kind === "rows" ? block.rows : []),
      );
      const shown = Object.fromEntries((rows ?? []).map((row) => [row.key, row.label]));
      expect(shown).toMatchObject(settings?.labels ?? {});
    },
  );
});
