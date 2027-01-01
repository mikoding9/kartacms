import { describe, expect, it } from "vitest";
import type { Style, StyleSpec } from "../api/types.ts";
import { changeLegend, LEGEND_KEY, withLegend } from "./legendSettings.ts";
import { defaultDrawing, EDITOR_KEY, modelOf, modelToSpec } from "./model.ts";
import { draftSpec, initialDraft, withDraftLegend } from "./StyleEditor.tsx";
import { prettyJson } from "./spec.ts";

describe("changeLegend", () => {
  it("trims texts, and an empty one removes the entry", () => {
    const labelled = changeLegend(null, { label: { key: "value:1", text: " Primary road " } }, [
      "value:1",
    ]);
    expect(labelled).toEqual({ labels: { "value:1": "Primary road" } });
    expect(changeLegend(labelled, { label: { key: "value:1", text: "  " } }, ["value:1"])).toBe(
      null,
    );
    expect(changeLegend(null, { title: " Roads " }, [])).toEqual({ title: "Roads" });
    expect(changeLegend({ title: "Roads" }, { title: "" }, [])).toBe(null);
  });

  it("drops labels whose row is gone, and leaves hidden out when it is off", () => {
    const current = { hidden: true as const, labels: { "value:1": "One", "value:2": "Two" } };
    expect(changeLegend(current, { hidden: false }, ["value:2", "other"])).toEqual({
      labels: { "value:2": "Two" },
    });
    expect(changeLegend(null, { hidden: true }, [])).toEqual({ hidden: true });
  });
});

describe("withLegend", () => {
  it("keeps other metadata, and leaves no empty one behind", () => {
    const layers = [{ id: "a", type: "fill" }];
    const spec = withLegend({ layers, metadata: { mine: 1 } }, { title: "T" });
    expect(spec.metadata).toEqual({ mine: 1, [LEGEND_KEY]: { title: "T" } });
    expect(withLegend(spec, null).metadata).toEqual({ mine: 1 });
    expect(withLegend(withLegend({ layers }, { title: "T" }), null)).toEqual({ layers });
  });
});

describe("the legend in a draft", () => {
  const style = (spec: StyleSpec): Style => ({
    id: "s",
    layerId: "l",
    name: "S",
    spec,
    isDefault: true,
    usedBy: 0,
    createdAt: "",
    updatedAt: "",
  });
  const old = { title: "Old" };
  const model = defaultDrawing("polygon");
  const visual = style(modelToSpec(modelOf(model), "polygon", { mine: 1, [LEGEND_KEY]: old }));
  const saved = (draft: ReturnType<typeof initialDraft>, of: Style) => {
    const result = draftSpec(draft, of, "polygon");
    if (!("spec" in result)) throw new Error(result.error);
    return result;
  };

  it("changes a visual style in both modes without making it JSON-only", () => {
    for (const mode of ["visual", "json"] as const) {
      const draft = withDraftLegend(initialDraft(visual, "polygon", mode), { title: "New" });
      const { source, spec } = saved(draft, visual);
      expect(source).toBe("visual");
      expect(spec.layers).toEqual(visual.spec.layers);
      expect(spec.metadata).toEqual({
        mine: 1,
        [LEGEND_KEY]: { title: "New" },
        [EDITOR_KEY]: modelOf(model),
      });
      // Removing it does not bring the stored one back.
      expect(saved(withDraftLegend(draft, null), visual).spec.metadata).toEqual({
        mine: 1,
        [EDITOR_KEY]: modelOf(model),
      });
    }
  });

  // The form has no setting for a gap inside a line, so it can't read this back.
  const DOUBLE = { id: "x", type: "line", paint: { "line-gap-width": 2 } };

  it("stays with layers edited as JSON, which make the style JSON-only", () => {
    const start = initialDraft(visual, "polygon", "json");
    const edited = {
      ...start,
      jsonText: prettyJson({ ...visual.spec, layers: [DOUBLE] }),
      edited: true,
    };
    const { source, spec } = saved(withDraftLegend(edited, { title: "New" }), visual);
    expect(source).toBe("json");
    expect(spec).toEqual({
      layers: [DOUBLE],
      metadata: { mine: 1, [LEGEND_KEY]: { title: "New" } },
    });
  });

  it("leaves the layers of a style whose settings were only inferred as stored", () => {
    const plain = style({ layers: visual.spec.layers });
    const draft = initialDraft(plain, "polygon");
    expect(draft).toMatchObject({ mode: "visual", inferred: true });
    expect(saved(withDraftLegend(draft, { title: "New" }), plain).spec).toEqual({
      layers: visual.spec.layers,
      metadata: { [LEGEND_KEY]: { title: "New" } },
    });
  });

  it("does nothing while the JSON does not parse", () => {
    const broken = { ...initialDraft(visual, "polygon", "json"), jsonText: "{" };
    expect(withDraftLegend(broken, { title: "New" })).toBe(broken);
  });
});
