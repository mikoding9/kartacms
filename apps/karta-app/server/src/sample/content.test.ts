/** The sample data as it comes with the server (D-218): the file, and the map for it. */
import { DatabaseSync } from "node:sqlite";
import { dataBlockProblem, dataBlocks } from "@karta/job-types/map-data";
import { describe, expect, it } from "vitest";
import { badAddress } from "../maps/design.js";
import { validateLayerStyle } from "../styles/validate.js";
import {
  readSampleFile,
  readSampleMap,
  SAMPLE_FILE_PATH,
  tableInFile,
  withLayerIds,
} from "./content.js";

const PG_TYPES: Record<string, string> = {
  TEXT: "text",
  REAL: "double precision",
  MEDIUMINT: "integer",
  BOOLEAN: "boolean",
  DATETIME: "timestamp with time zone",
};

/** The columns of a table in the file, as they are once loaded, without its id and geometry. */
function columnsOf(table: string): { name: string; type: string }[] {
  const file = new DatabaseSync(SAMPLE_FILE_PATH, { readOnly: true });
  try {
    const rows = file.prepare(`select name, type from pragma_table_info(?)`).all(table);
    return rows
      .filter((r) => r.name !== "fid" && r.name !== "geom")
      .map((r) => ({ name: String(r.name), type: PG_TYPES[String(r.type)] ?? String(r.type) }));
  } finally {
    file.close();
  }
}

/** The fields that a style's expressions get. */
const fieldsRead = (style: unknown): string[] =>
  [...JSON.stringify(style).matchAll(/\["get","([^"]+)"\]/g)].map((m) => m[1] ?? "");

describe("the sample data", () => {
  it("is one small file", async () => {
    const file = await readSampleFile();
    expect(file.byteLength).toBeLessThan(1_000_000);
    expect(Buffer.from(file.subarray(0, 15)).toString()).toBe("SQLite format 3");
  });

  it("has a map whose design, styles and texts only name what is in the file", async () => {
    const map = await readSampleMap();
    const ids = new Map(map.layers.map((l, i) => [l.table, `id-${i}`]));
    const design = withLayerIds(map.design, ids);
    expect(badAddress(design)).toBeNull();
    for (const { table, about, interaction, style } of map.layers) {
      const fields = columnsOf(table);
      const columns = fields.map((f) => f.name);
      expect(columns.length).toBeGreaterThan(0);
      expect(about.fields.map((f) => f.name)).toEqual(columns);
      expect(columns).toContain(about.popupTitle);
      expect(columns).toEqual(expect.arrayContaining(about.searchAttributes));
      const texts = `${interaction.text ?? ""}${interaction.label ?? ""}`;
      const named = [...texts.matchAll(/\{([^{}]+)\}/g)].map((m) => m[1]);
      expect(columns).toEqual(expect.arrayContaining(named));
      expect(columns).toEqual(expect.arrayContaining(fieldsRead(style)));
      const checked = validateLayerStyle(style, {
        slug: table,
        kind: "vector",
        sprites: [],
        glyphs: "http://localhost/pub/glyphs/{fontstack}/{range}.pbf",
      } as Parameters<typeof validateLayerStyle>[1]);
      expect(checked).toMatchObject({ ok: true });
      // Fonts that Karta has itself, for when no basemap can be reached.
      for (const [font] of JSON.stringify(style).matchAll(/"text-font":\["[^"]+"\]/g))
        expect(font).toBe('"text-font":["Noto Sans Regular"]');
      for (const block of dataBlocks(design).filter((b) => b.layer === ids.get(table)))
        expect(dataBlockProblem(block, fields)).toBeUndefined();
    }
  });

  it("has a page with a legend, a number, a chart, a filter and what to try", async () => {
    const { design } = await readSampleMap();
    const types = (design.panels ?? []).flatMap((p) => p.blocks.map((b) => b.type));
    expect(types).toEqual(
      expect.arrayContaining(["title", "text", "number", "chart", "filter", "layers", "tools"]),
    );
  });

  it("finds the file's table in the name that the worker gives", () => {
    expect(tableInFile("earthquakes_0123456789ab")).toBe("earthquakes");
    expect(tableInFile("cities")).toBe("cities");
  });

  it("refuses a design that names no layer of the file", async () => {
    const { design } = await readSampleMap();
    expect(() => withLayerIds(design, new Map())).toThrow("table:earthquakes");
  });
});
