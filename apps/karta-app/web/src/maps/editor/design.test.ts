import { checkDesign } from "@karta/job-types/map-design";
import type { BlockType, PageDesign } from "@karta/job-types/map-page";
import { describe, expect, it } from "vitest";
import { BUNDLED_FONTS } from "../../page/fonts.ts";
import { contrast, lookColors } from "../../page/look.ts";
import type { DataSource } from "./dataSource.ts";
import {
  addPanel,
  BLOCK_NAMES,
  blockHint,
  changeDesign,
  copyPanel,
  findBlock,
  idProblem,
  newBlock,
  panelName,
  placeBlock,
  removeBlock,
  removePanel,
  renameId,
  stepBlock,
  stepPanel,
  updateBlock,
  updatePanel,
  usualDesign,
} from "./design.ts";
import { BLOCK_GROUPS, dropRow } from "./LayoutDrawer.tsx";
import { LAYOUTS } from "./layouts.ts";
import { LOOKS } from "./looks.ts";

const divider = (id: string) => ({ id, type: "divider" as const });
const DESIGN: PageDesign = {
  version: 1,
  panels: [
    { id: "p1", place: "top-left", blocks: [divider("a"), divider("b")] },
    { id: "p2", place: "dock-right", heading: "More", blocks: [divider("c")] },
  ],
};
/** "p1:a,b p2:c" */
const spell = (design: PageDesign | null) =>
  design?.panels.map((p) => `${p.id}:${p.blocks.map((b) => b.id)}`).join(" ");

const SOURCES: DataSource[] = [
  {
    id: "7d4f3f0e-6f0f-4d53-9a35-5a1f3f3f0a01",
    title: "Parks",
    fields: [
      { name: "id", type: "int4", label: "id", key: true },
      { name: "kind", type: "text", label: "Kind", key: false },
      { name: "area", type: "float8", label: "Area", key: false },
      { name: "opened", type: "date", label: "Opened", key: false },
      { name: "open", type: "bool", label: "Open", key: false },
    ],
  },
];

describe("a map's design", () => {
  it("starts valid: the usual page, and each new block", () => {
    expect(checkDesign(usualDesign())).toMatchObject({ ok: true });
    const blocks = (Object.keys(BLOCK_NAMES) as BlockType[]).flatMap(
      (type) => newBlock(type, SOURCES) ?? [],
    );
    // All but the marker, which only the server makes (D-223).
    expect(blocks).toHaveLength(Object.keys(BLOCK_NAMES).length - 1);
    expect(newBlock("closed", SOURCES)).toBeNull();
    const offered = BLOCK_GROUPS.flat().flatMap((group) => group.types);
    expect(offered.toSorted()).toEqual(blocks.map((block) => block.type).toSorted());
    expect(newBlock("chart", [])).toBeNull();
    const { design } = addPanel({ version: 1, panels: [] }, "left", blocks);
    expect(checkDesign(design)).toMatchObject({ ok: true });
    expect(new Set(blocks.map((block) => block.id)).size).toBe(blocks.length);
  });

  it("keeps the other parts of a design, and is none when nothing is left", () => {
    const looked = changeDesign(null, { look: { radius: 4 } });
    expect(looked).toEqual({ version: 1, look: { radius: 4 } });
    const both = changeDesign(looked, { panels: [] });
    expect(changeDesign(both, { panels: undefined })).toEqual(looked);
    expect(changeDesign(looked, { look: undefined })).toBeNull();
  });

  it("has ready-made pages that are valid", () => {
    for (const { make } of LAYOUTS) {
      for (const page of [make(), make(SOURCES)]) {
        expect(checkDesign({ version: 1, ...page })).toMatchObject({ ok: true });
      }
      const page = make();
      // Words without a background can't be read on every map; the tools bring their own.
      const bare = page.panels.filter((panel) => panel.plain).flatMap((panel) => panel.blocks);
      expect(bare.every((block) => block.type === "tools")).toBe(true);
    }
    for (const { look } of LOOKS) {
      expect(checkDesign({ version: 1, look })).toMatchObject({ ok: true });
      const { text, background } = lookColors(look);
      expect(contrast(text, background)).toBeGreaterThan(4.5);
      for (const name of [look.font, look.headingFont]) {
        if (name) expect(BUNDLED_FONTS).toHaveProperty(name);
      }
    }
  });

  it("changes a panel or block, and takes settings off", () => {
    const wide = updatePanel(DESIGN, "p2", { width: 200, heading: undefined });
    expect(wide.panels[1]).toEqual({
      id: "p2",
      place: "dock-right",
      width: 200,
      blocks: [divider("c")],
    });
    const spaced = updateBlock(DESIGN, "b", { space: 8 });
    expect(findBlock(spaced, "b")?.block).toEqual({ ...divider("b"), space: 8 });
    expect(findBlock(updateBlock(spaced, "b", { space: undefined }), "b")?.block).toEqual(
      divider("b"),
    );
    // What didn't change stays the same object.
    expect(spaced.panels[1]).toBe(DESIGN.panels[1]);
  });

  it("moves, copies and removes", () => {
    expect(spell(placeBlock(DESIGN, divider("a"), "p2", 1))).toBe("p1:b p2:c,a");
    expect(spell(placeBlock(DESIGN, divider("a"), "p1", 1))).toBe("p1:b,a p2:c");
    expect(spell(removeBlock(DESIGN, "a"))).toBe("p1:b p2:c");
    expect(spell(removePanel(DESIGN, "p1"))).toBe("p2:c");
    const copy = copyPanel(DESIGN, "p1");
    expect(copy.design.panels.map((panel) => panel.id)).toEqual(["p1", copy.id, "p2"]);
    expect(checkDesign(copy.design)).toMatchObject({ ok: true });
  });

  it("moves a hidden block, and never copies it (D-223)", () => {
    const hidden = { id: "h", type: "closed" as const };
    const design = placeBlock(DESIGN, hidden, "p1", 1);
    expect(spell(placeBlock(design, hidden, "p2", 0))).toBe("p1:a,b p2:h,c");
    expect(copyPanel(design, "p1").design.panels[1]?.blocks).toHaveLength(2);
    expect(blockHint(hidden)).toBe("About a layer you can't see");
  });

  it("steps through the list with the keyboard, blocks past their panel's end", () => {
    expect(spell(stepPanel(DESIGN, "p1", 1))).toBe("p2:c p1:a,b");
    expect(stepPanel(DESIGN, "p1", -1)).toBeNull();
    expect(spell(stepBlock(DESIGN, "a", 1))).toBe("p1:b,a p2:c");
    expect(spell(stepBlock(DESIGN, "b", 1))).toBe("p1:a p2:b,c");
    expect(spell(stepBlock(DESIGN, "c", -1))).toBe("p1:a,b,c p2:");
    expect(stepBlock(DESIGN, "a", -1)).toBeNull();
  });

  it("drops one row on another", () => {
    expect(spell(dropRow(DESIGN, "p2", "a"))).toBe("p2:c p1:a,b");
    expect(spell(dropRow(DESIGN, "p1", "p2"))).toBe("p2:c p1:a,b");
    expect(dropRow(DESIGN, "p1", "b")).toBeNull();
    expect(spell(dropRow(DESIGN, "a", "b"))).toBe("p1:b,a p2:c");
    expect(spell(dropRow(DESIGN, "b", "a"))).toBe("p1:b,a p2:c");
    expect(spell(dropRow(DESIGN, "c", "b"))).toBe("p1:a,c,b p2:");
    expect(spell(dropRow(DESIGN, "a", "p2"))).toBe("p1:b p2:a,c");
  });

  it("names parts by what they hold", () => {
    expect(DESIGN.panels.map(panelName)).toEqual(["Divider, Divider", "More"]);
    expect(panelName({ id: "p", place: "left", blocks: [] })).toBe("Empty panel");
    expect(blockHint({ id: "b", type: "picture", image: null })).toBe("None chosen yet");
  });
});

describe("ids that the author names (D-230)", () => {
  const filter = (id: string) => ({
    id,
    type: "filter" as const,
    layer: "l1",
    field: "kind",
    form: "values" as const,
  });
  const link = (choices: object) => `/m/city#filter=${encodeURIComponent(JSON.stringify(choices))}`;
  const design: PageDesign = {
    version: 1,
    css: '[data-id="b-kind"] { color: red } [data-id=b-kind]{} [data-id=\'v-1\'] {} [data-id="b-kind-2"] {}',
    views: [
      { id: "v-1", name: "Old town", center: [1, 2], zoom: 3 },
      { id: "v-2", name: "Harbour", center: [1, 2], zoom: 3 },
    ],
    panels: [
      {
        id: "p-1",
        place: "left",
        blocks: [
          filter("b-kind"),
          filter("b-kind-2"),
          { id: "b-go", type: "button", label: "Go", action: { type: "view", view: "v-1" } },
          { id: "b-views", type: "views", only: ["v-2", "v-1"] },
          {
            id: "b-link",
            type: "button",
            label: "Parks",
            action: {
              type: "link",
              href: link({ "b-kind": { in: ["park"] }, "b-kind-2": { on: true } }),
            },
          },
          { id: "b-pic", type: "picture", image: null, href: link({ "b-kind": { in: ["a"] } }) },
          {
            id: "b-text",
            type: "text",
            text: `See [the parks](${link({ "b-kind": { in: ["park"] } })}) or [all](/m/city#filter=).`,
          },
        ],
      },
    ],
  };

  it("says why an id is refused", () => {
    expect(idProblem(design, "b-kind", "b-kind")).toBeNull();
    expect(idProblem(design, "kind-of-place", "b-kind")).toBeNull();
    expect(idProblem(design, "", "b-kind")).toMatch(/needs an id/);
    expect(idProblem(design, "Kind", "b-kind")).toMatch(/lower-case letters, digits and hyphens/);
    expect(idProblem(design, "kind of", "b-kind")).toMatch(/lower-case/);
    expect(idProblem(design, "-kind", "b-kind")).toMatch(/start with a letter or a digit/);
    expect(idProblem(design, "a".repeat(41), "b-kind")).toMatch(/At most 40/);
    // Unique among panels, blocks and saved views together.
    for (const taken of ["p-1", "b-go", "v-2"]) {
      expect(idProblem(design, taken, "b-kind")).toMatch(/Another panel, block or saved view/);
    }
  });

  it("renames a block with the links and the CSS that name it", () => {
    const next = renameId(design, "block", "b-kind", "kind");
    expect(checkDesign(next)).toMatchObject({ ok: true });
    const [panel] = next.panels;
    expect(panel?.blocks.map((b) => b.id)).toEqual([
      "kind",
      "b-kind-2",
      "b-go",
      "b-views",
      "b-link",
      "b-pic",
      "b-text",
    ]);
    const choices = (address: string) =>
      JSON.parse(new URLSearchParams(address.slice(address.indexOf("#") + 1)).get("filter") ?? "");
    const blocks = Object.fromEntries((panel?.blocks ?? []).map((b) => [b.id, b]));
    const button = blocks["b-link"];
    expect(
      button?.type === "button" && button.action.type === "link" && button.action.href,
    ).toMatch(/^\/m\/city#filter=/);
    expect(
      button?.type === "button" && button.action.type === "link" && choices(button.action.href),
    ).toEqual({ kind: { in: ["park"] }, "b-kind-2": { on: true } });
    const picture = blocks["b-pic"];
    expect(picture?.type === "picture" && choices(picture.href ?? "")).toEqual({
      kind: { in: ["a"] },
    });
    const text = blocks["b-text"];
    const address = (text?.type === "text" && /\(([^)]*)\)/.exec(text.text ?? "")?.[1]) || "";
    expect(choices(address)).toEqual({ kind: { in: ["park"] } });
    expect(text?.type === "text" && text.text).toContain("or [all](/m/city#filter=).");
    // Only the very id, however it was quoted.
    expect(next.css).toBe(
      '[data-id="kind"] { color: red } [data-id="kind"]{} [data-id=\'v-1\'] {} [data-id="b-kind-2"] {}',
    );
    // Nothing else changed.
    expect(next.views).toEqual(design.views);
  });

  it("renames a saved view with the buttons and lists that lead to it", () => {
    const next = renameId(design, "view", "v-1", "old-town");
    expect(next.views?.map((v) => v.id)).toEqual(["old-town", "v-2"]);
    const [panel] = next.panels;
    expect(panel?.blocks[2]).toMatchObject({ action: { type: "view", view: "old-town" } });
    expect(panel?.blocks[3]).toMatchObject({ only: ["v-2", "old-town"] });
    expect(next.css).toContain('[data-id="old-town"]');
    expect(panel?.blocks[4]).toEqual(design.panels[0]?.blocks[4]);
  });

  it("renames a panel", () => {
    const next = renameId(design, "panel", "p-1", "story");
    expect(next.panels.map((p) => p.id)).toEqual(["story"]);
    expect(next.panels[0]?.blocks).toEqual(design.panels[0]?.blocks);
    expect(renameId(design, "panel", "p-1", "p-1")).toBe(design);
  });
});

describe("a chart's own colours (D-233)", () => {
  const design = (more: object) => ({
    version: 1,
    panels: [
      {
        id: "p",
        place: "left",
        blocks: [{ id: "c", type: "chart", form: "bars", layer: "l", field: "kind", ...more }],
      },
    ],
  });
  const colour = (value: unknown, color = "#ff0000") => ({ value, color });

  it("are optional, and checked", () => {
    expect(checkDesign(design({}))).toEqual({ ok: true, design: design({}) });
    const own = design({
      color: "#00ff00",
      colors: [colour("a"), colour(1), colour(true), colour(null), colour("null"), colour("")],
    });
    expect(checkDesign(own)).toEqual({ ok: true, design: own });
    const problem = (more: object) => {
      const result = checkDesign(design(more));
      return result.ok ? null : result.problem;
    };
    expect(problem({ colors: [colour("a"), colour("a")] })).toMatch(/Name each value once/);
    expect(problem({ colors: [colour(1), colour("1")] })).toMatch(/Name each value once/);
    expect(problem({ colors: [colour("a", "red")] })).toMatch(/colors\[0\]\.color/);
    expect(problem({ color: "url(x)" })).toMatch(/color/);
    const many = Array.from({ length: 51 }, (_, index) => colour(index));
    expect(problem({ colors: many })).toMatch(/colors/);
  });
});
