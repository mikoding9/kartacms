import { describe, expect, it } from "vitest";
import type { MapGroup, MapLayerInput } from "../api/types.ts";
import {
  addLayers,
  dropItem,
  groupsOf,
  itemsFrom,
  layersOf,
  type MapItem,
  removeGroup,
  removeLayer,
  setGroup,
  stepItem,
} from "./items.ts";

const layer = (layerId: string, groupId: string | null = null): MapLayerInput => ({
  layerId,
  styleId: null,
  visible: true,
  opacity: 1,
  groupId,
  filter: null,
  interaction: null,
  style: null,
  below: null,
});

/** "a G(b c) d", top first; "G-" is folded, "G()" empty. */
function list(text: string): MapItem[] {
  return [...text.matchAll(/([A-Z])(-?)\(([^)]*)\)|([a-z])/g)].map(
    ([, group, folded, inner = "", single]) =>
      group
        ? {
            kind: "group",
            group: { id: group, title: group, folded: folded === "-" },
            layers: [...inner.replaceAll(" ", "")].map((id) => layer(id, group)),
          }
        : { kind: "layer", layer: layer(single as string) },
  );
}

const text = (items: readonly MapItem[] | null) =>
  items
    ?.map((item) =>
      item.kind === "group"
        ? `${item.group.id}${item.group.folded ? "-" : ""}(${item.layers.map((l) => l.layerId).join(" ")})`
        : item.layer.layerId,
    )
    .join(" ") ?? null;

describe("the map's layers and groups (D-174)", () => {
  it("reads the API's layers, bottom first, and gives them back", () => {
    const layers = [layer("a"), layer("b", "G"), layer("c", "G"), layer("d")];
    const groups: MapGroup[] = [{ id: "G", title: "G", folded: true }];
    const items = itemsFrom(layers, groups);
    expect(text(items)).toBe("d G-(c b) a");
    expect(layersOf(items)).toEqual(layers);
    expect(groupsOf([...items, ...list("H()")])).toEqual(groups);
  });

  it.each([
    ["a b", "a", 1, "b a"],
    ["a b", "a", -1, null],
    ["a G(b c)", "a", 1, "G(a b c)"],
    ["G(b c) a", "a", -1, "G(b c a)"],
    ["G() a", "a", -1, "G(a)"],
    ["a G-(b c)", "a", 1, "G-(b c) a"],
    ["G(b c)", "b", 1, "G(c b)"],
    ["G(b c)", "b", -1, "b G(c)"],
    ["G(b c)", "c", 1, "G(b) c"],
    ["G(b)", "b", 1, "G() b"],
    ["a G(b c) H(d)", "G", 1, "a H(d) G(b c)"],
    ["a G(b c)", "G", -1, "G(b c) a"],
    ["G(b c)", "G", 1, null],
  ] as const)("%s: %s by %i gives %s", (before, id, by, after) => {
    expect(text(stepItem(list(before), id, by))).toBe(after);
  });

  it.each([
    ["a b c", "a", "c", "b c a"],
    ["a b c", "c", "a", "c a b"],
    ["a G(b c)", "a", "b", "G(b a c)"],
    ["G(b c) a", "a", "c", "G(b a c)"],
    ["G(b c d)", "b", "c", "G(c b d)"],
    ["a G(b c)", "c", "a", "c a G(b)"],
    ["G(b c) a", "b", "a", "G(c) a b"],
    ["a G(b c)", "a", "G", "G(a b c)"],
    ["G(b) H(c)", "b", "c", "G() H(c b)"],
    ["a b G(c)", "G", "a", "G(c) a b"],
    ["G(b) a H(c d)", "G", "d", "a H(c d) G(b)"],
    ["G(b c)", "G", "b", null],
    ["a b", "a", "a", null],
  ])("%s: %s dropped on %s gives %s", (before, id, target, after) => {
    expect(text(dropItem(list(before), id, target))).toBe(after);
  });

  it.each([
    ["a b G(c d)", "a", "G", "b G(a c d)"],
    ["G(c d) a b", "b", "G", "G(c d b) a"],
    ["G(b c)", "c", null, "c G(b)"],
    ["G() a b", "b", "G", "a G(b)"],
    ["H() G(b c)", "c", "H", "H(c) G(b)"],
    ["a G(b)", "b", "G", "a G(b)"],
  ])("%s: %s put in %s gives %s", (before, id, group, after) => {
    const next = setGroup(list(before), id, group);
    expect(text(next)).toBe(after);
    expect(layersOf(next).find((item) => item.layerId === id)?.groupId).toBe(group);
  });

  it("adds on top, and removes a layer or only its group", () => {
    expect(text(addLayers(list("G(a)"), ["b", "a", "c"]))).toBe("c b G(a)");
    expect(text(removeLayer(list("a G(b)"), "b"))).toBe("a G()");
    const flat = removeGroup(list("a G(b c) d"), "G");
    expect(text(flat)).toBe("a b c d");
    expect(layersOf(flat).every((item) => item.groupId === null)).toBe(true);
  });
});
