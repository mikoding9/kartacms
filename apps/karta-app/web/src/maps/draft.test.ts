import { describe, expect, it } from "vitest";
import type { MapLayerInput } from "../api/types.ts";
import {
  basemapParam,
  mapStyleUrl,
  sameDraft,
  saveBody,
  unionExtent,
  validateDraft,
  viewFromCamera,
  withBasemapValue,
} from "./draft.ts";
import { itemsFrom, type MapItem } from "./items.ts";

const layer = (layerId: string): MapLayerInput => ({
  layerId,
  styleId: null,
  visible: true,
  opacity: 1,
  groupId: null,
  filter: null,
  interaction: null,
  style: null,
  below: null,
});
const group = (title: string, layers: MapLayerInput[] = []): MapItem => ({
  kind: "group",
  group: { id: `g-${title}`, title, folded: false },
  layers,
});

const DRAFT = {
  title: " Parks ",
  slug: "parks",
  description: "  ",
  keywords: ["parks", "green"],
  basemapId: null,
  noBasemap: false,
  view: null,
  items: itemsFrom([layer("a"), layer("b")], []),
  design: null,
};

describe("map draft", () => {
  it("builds the save body with trimmed fields", () => {
    expect(saveBody(DRAFT, 4)).toEqual({
      revision: 4,
      slug: "parks",
      title: "Parks",
      description: null,
      keywords: ["parks", "green"],
      basemapId: null,
      noBasemap: false,
      view: null,
      layers: [layer("a"), layer("b")],
      groups: [],
      design: null,
    });
  });

  it("sends groups that hold a layer, and takes an empty one for no change (D-174)", () => {
    const draft = { ...DRAFT, items: [group("Empty"), group(" Base ", [layer("b"), layer("a")])] };
    expect(saveBody(draft, 4)).toMatchObject({
      layers: [
        { layerId: "a", groupId: "g- Base " },
        { layerId: "b", groupId: "g- Base " },
      ],
      groups: [{ id: "g- Base ", title: "Base", folded: false }],
    });
    expect(sameDraft(DRAFT, { ...DRAFT, items: [group("Empty"), ...DRAFT.items] })).toBe(true);
    expect(sameDraft(DRAFT, draft)).toBe(false);
  });

  it("wants a title for each group it saves", () => {
    const items = [group(" ", [layer("a")]), group("x".repeat(101), [layer("b")])];
    const { groups } = validateDraft({ ...DRAFT, items });
    expect(Object.values(groups ?? {})).toEqual([
      "Give the group a title.",
      "At most 100 characters.",
    ]);
    expect(validateDraft({ ...DRAFT, items: [group("")] })).toEqual({});
  });

  it("validates title, slug and description", () => {
    expect(validateDraft(DRAFT)).toEqual({});
    expect(validateDraft({ ...DRAFT, title: "", slug: "Not ok" })).toEqual({
      title: expect.any(String),
      slug: expect.any(String),
    });
  });

  it("won't save a block that leads to a bad address, but keeps it in the draft (D-203)", () => {
    const leadingTo = (href: string) => ({
      ...DRAFT,
      design: {
        version: 1 as const,
        panels: [
          {
            id: "p",
            place: "left" as const,
            blocks: [
              {
                id: "b",
                type: "button" as const,
                label: "Go",
                action: { type: "link" as const, href },
              },
            ],
          },
        ],
      },
    });
    expect(validateDraft(leadingTo("https://example.org"))).toEqual({});
    expect(validateDraft(leadingTo("/explore"))).toEqual({});
    expect(validateDraft(leadingTo('#filter={"a":["b"]}'))).toEqual({});
    for (const href of ["", "javascript:alert(1)", "#javascript:alert(1)", "#", "example"]) {
      expect(validateDraft(leadingTo(href)).blocks).toEqual({ b: expect.any(String) });
    }
    expect(sameDraft(DRAFT, leadingTo("/explore"))).toBe(false);
  });

  it("spells the basemap choice", () => {
    expect(withBasemapValue(DRAFT, "none")).toMatchObject({ basemapId: null, noBasemap: true });
    expect(withBasemapValue(DRAFT, "bm")).toMatchObject({ basemapId: "bm", noBasemap: false });
    const saved = { basemapId: null, noBasemap: false };
    expect(basemapParam(saved, saved, "def")).toBeNull();
    expect(basemapParam({ basemapId: null, noBasemap: true }, saved, "def")).toBe("none");
    expect(basemapParam({ basemapId: "bm", noBasemap: false }, saved, "def")).toBe("bm");
    expect(basemapParam(saved, { basemapId: "bm", noBasemap: false }, "def")).toBe("def");
    expect(basemapParam(saved, null, "def")).toBe("def");
    expect(mapStyleUrl("my map", "none")).toBe(
      "/pub/maps/my%20map/style.json?plain=true&basemap=none",
    );
  });

  it("rounds and bounds a camera", () => {
    expect(
      viewFromCamera({ lng: 190.1234567, lat: 89, zoom: 7.4567, bearing: -190, pitch: 30.04 }),
    ).toEqual({ center: [-169.876543, 85.06], zoom: 7.46, bearing: 170, pitch: 30 });
  });

  it("unions extents", () => {
    expect(
      unionExtent([{ extent: [0, 0, 10, 10] }, { extent: null }, { extent: [-5, 2, 3, 20] }]),
    ).toEqual([-5, 0, 10, 20]);
    expect(unionExtent([{ extent: null }])).toBeNull();
  });
});
