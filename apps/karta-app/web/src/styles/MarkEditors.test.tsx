/** The style form's raised shapes and heat map (D-234). */
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { Map as MapLibreMap } from "maplibre-gl";
import { afterEach, describe, expect, it, vi } from "vitest";
import { makeLayer, stubFetch } from "../test/utils.tsx";
import { chooseOption } from "../ui/testing.ts";
import { DEFAULT_HEAT, DEFAULT_RAISED } from "./marks.ts";
import {
  type Drawing,
  defaultDrawing,
  defaultModel,
  type EditorModel,
  geometryFamily,
  MAX_DRAWINGS,
  modelOf,
  modelToLayers,
} from "./model.ts";
import { PreviewMap, TiltPreview } from "./previewTilt.tsx";
import { VisualEditor } from "./VisualEditor.tsx";

const attributes = [
  { name: "id", type: "integer" },
  { name: "name", type: "text" },
  { name: "floors", type: "integer" },
];
const layerOf = (geometryType: string, more: object = {}) =>
  makeLayer({ geometryType, primaryKey: "id", attributes, ...more });

/** The form over a model it changes, as the style editor holds it. */
function open(geometryType: string, start?: EditorModel, more: object = {}) {
  const layer = layerOf(geometryType, more);
  const family = geometryFamily(geometryType);
  const held = {
    model: start ?? defaultModel(family),
    drawing: (id = "main") => held.model.drawings.find((item) => item.id === id) as Drawing,
  };
  const editor = () => (
    <VisualEditor
      layer={layer}
      family={family}
      model={held.model}
      fonts={["Noto Sans Regular"]}
      disabled={false}
      onChange={(update) => {
        held.model = update(held.model);
        view.rerender(editor());
      }}
    />
  );
  const view = render(editor());
  return held;
}
const raised = (change = {}): Drawing => ({
  ...defaultDrawing("polygon"),
  mark: "raised",
  raised: { ...DEFAULT_RAISED, ...change },
});
const heat = (change: Partial<Drawing> = {}): Drawing => ({
  ...defaultDrawing("point"),
  mark: "heat",
  heat: DEFAULT_HEAT,
  ...change,
});
const pick = (label: string, option: string) =>
  chooseOption(screen.getByRole("combobox", { name: label }), option);
const headings = () =>
  screen.getAllByRole("heading", { level: 3 }).map((heading) => heading.textContent);
const card = (name: RegExp) => screen.queryByRole("radio", { name });

afterEach(() => vi.unstubAllGlobals());

describe("the cards of what a drawing draws", () => {
  it.each([
    ["MultiPolygon", true, false],
    ["Point", false, true],
    ["LineString", false, false],
    ["Geometry", true, true],
  ])("%s: only what the geometry can be", async (type, polygons, points) => {
    open(type);
    // Only labels to choose beside the lines themselves: that stays folded away.
    expect(card(/^Only labels/) !== null).toBe(polygons || points);
    expect(card(/^Raised shapes/) !== null).toBe(polygons);
    expect(card(/^Heat map/) !== null).toBe(points);
  });

  it("changes the form, and keeps the settings of the shape for the way back", async () => {
    const held = open("Polygon");
    await userEvent.clear(screen.getByLabelText("Outline width (px)"));
    await userEvent.type(screen.getByLabelText("Outline width (px)"), "4");
    await userEvent.click(card(/^Raised shapes/) as HTMLElement);
    expect(held.drawing().mark).toBe("raised");
    expect(headings()).toEqual(["What it draws", "Colour by", "Height", "Appearance", "Labels"]);
    expect(screen.queryByLabelText("Outline width (px)")).toBeNull();
    expect(screen.getByText("Tilt the map to see the heights")).toBeInTheDocument();
    // No preview beside this form.
    expect(screen.queryByRole("button", { name: /the preview/ })).toBeNull();
    await userEvent.click(screen.getByRole("radio", { name: /^The features/ }));
    expect(screen.getByLabelText("Outline width (px)")).toHaveValue("4");
  });

  it.each([
    ["Polygon", /^Raised shapes/, "fill-extrusion"],
    ["Point", /^Heat map/, "heatmap"],
    ["Geometry", /^Raised shapes/, "fill-extrusion"],
    ["Geometry", /^Heat map/, "heatmap"],
  ])("%s, %s: no lines and no draw order, which are kept (D-232)", async (type, name, drawn) => {
    const look = { dash: [4, 2], blur: 2 };
    const order = { attribute: "floors", top: "large" } as const;
    const family = geometryFamily(type);
    const start = { ...defaultDrawing(family), line: look, outline: look, order };
    const held = open(type, modelOf(start));
    const sections = () => screen.queryAllByRole("button", { name: /pattern, |^Draw order/i });
    const before = sections().length;
    expect(before).toBeGreaterThan(0);
    await userEvent.click(card(name) as HTMLElement);
    expect(sections()).toEqual([]);
    expect(held.drawing()).toMatchObject({ line: look, outline: look, order });
    const layers = modelToLayers(held.model, family);
    expect(layers.map((one) => one.type)).toEqual([drawn]);
    expect(layers[0]).not.toHaveProperty("layout");
    await userEvent.click(screen.getByRole("radio", { name: /^The features/ }));
    expect(sections()).toHaveLength(before);
    expect(modelToLayers(held.model, family)).toEqual(modelToLayers(modelOf(start), family));
  });
});

describe("the button that tilts the preview", () => {
  it("tilts it, and flattens it again, however it was tilted", async () => {
    let pitch = 0;
    const heard = new Set<() => void>();
    const map = {
      getPitch: () => pitch,
      on: (_: string, run: () => void) => heard.add(run),
      off: (_: string, run: () => void) => heard.delete(run),
      getContainer: () => ({ scrollIntoView: () => {} }),
      easeTo: ({ pitch: next }: { pitch: number }) => {
        pitch = next;
        for (const run of heard) run();
      },
    } as unknown as MapLibreMap;
    render(
      <PreviewMap value={map}>
        <TiltPreview />
      </PreviewMap>,
    );
    await userEvent.click(screen.getByRole("button", { name: "Tilt the preview" }));
    expect(pitch).toBe(55);
    await userEvent.click(screen.getByRole("button", { name: "Flatten the preview" }));
    expect(pitch).toBe(0);
  });
});

describe("raised shapes", () => {
  it("take their height from a field times a factor, and say what no value does", async () => {
    const held = open("Polygon", modelOf(raised()));
    expect(screen.getByLabelText("Height (m)")).toHaveValue("10");
    await userEvent.click(screen.getByRole("radio", { name: /^From a field/ }));
    expect(screen.queryByLabelText("Height (m)")).toBeNull();
    expect(screen.getByText(/Until a field is chosen, every shape is 10 m high/)).toHaveTextContent(
      "A feature without a height is drawn flat on the ground.",
    );
    await pick("Height field", "floors (integer)");
    await userEvent.clear(screen.getByLabelText("Metres for each unit"));
    await userEvent.type(screen.getByLabelText("Metres for each unit"), "3");
    expect(held.drawing().raised).toMatchObject({ heightAttribute: "floors", factor: 3 });
    // The base starts with the same unit.
    await userEvent.click(screen.getByRole("checkbox", { name: /Base from a field/ }));
    await pick("Base field", "floors (integer)");
    expect(held.drawing().raised).toMatchObject({ baseAttribute: "floors", baseFactor: 3 });
  });

  it("warn of a base that is not below the height", () => {
    open("Polygon", modelOf(raised({ base: 10 })));
    expect(screen.getByText(/The base is not below the height/)).toBeInTheDocument();
  });

  it("have one height where the layer has no numbers", () => {
    open("Polygon", modelOf(raised()), { attributes: [{ name: "name", type: "text" }] });
    expect(card(/^From a field/)).toHaveAttribute("aria-disabled", "true");
    expect(screen.getByLabelText("Height (m)")).toBeEnabled();
  });

  it("say that another drawing is needed for lines and points", () => {
    open("Geometry", modelOf(raised()));
    expect(screen.getByText(/Lines and points of this layer are not in this/)).toBeInTheDocument();
  });
});

describe("a field that is gone", () => {
  it("is said with what the map shows without it", () => {
    open("Polygon", modelOf(raised({ heightAttribute: "old", baseAttribute: "older" })));
    expect(screen.getByText(/no longer has “old”, so the shapes lie flat/)).toBeInTheDocument();
    expect(screen.getByText(/no longer has “older”, so the shapes start on/)).toBeInTheDocument();
  });

  it("says that a heat map is empty, once its weight counted", () => {
    open("Point", modelOf(heat({ heat: { ...DEFAULT_HEAT, weightAttribute: "old", max: 9 } })));
    expect(screen.getByText(/no longer has “old”, so the heat map is empty/)).toBeInTheDocument();
  });
});

describe("a heat map", () => {
  it("starts with a strength that grows, for a layer of many points", async () => {
    const held = open("Point", undefined, {
      extent: [106.77, -6.25, 106.87, -6.15],
      dataSize: { features: 12800, bytes: 1 },
    });
    await userEvent.click(card(/^Heat map/) as HTMLElement);
    expect(held.drawing().heat?.grow).toEqual({ from: 11, to: 15 });
    expect(held.drawing().heat?.strength).toBe(0.5);
    const zoom = screen.getByLabelText("Full strength from zoom");
    await userEvent.clear(zoom);
    await userEvent.type(zoom, "5");
    await userEvent.tab();
    expect(held.drawing().heat?.grow).toEqual({ from: 4, to: 5 });
    await userEvent.click(screen.getByRole("checkbox", { name: /Grow when zooming in/ }));
    expect(held.drawing().heat?.grow).toBeNull();
  });

  it("turns the ramp round, and keeps the hot end hot in the ramp that begins with red", async () => {
    const held = open("Point", modelOf(heat()));
    await pick("Colour ramp", "Red – yellow – blue (diverging)");
    expect(held.drawing().heat).toMatchObject({ ramp: "red-yellow-blue", reverse: true });
    await pick("Colour ramp", "Blues");
    expect(held.drawing().heat).toMatchObject({ ramp: "blues", reverse: false });
    await userEvent.click(screen.getByRole("checkbox", { name: /Turn the ramp round/ }));
    await pick("Colour ramp", "Greens");
    expect(held.drawing().heat).toMatchObject({ ramp: "greens", reverse: true });
  });

  it("says where the heat map and its circles overlap or leave a gap, and joins them", async () => {
    const circles = { ...defaultDrawing("point", "d2", "Circles"), minZoom: 9 };
    const held = open("Point", modelOf(heat({ maxZoom: 11 }), circles));
    expect(screen.getByText(/ends at zoom 11 and “Circles” starts at 9/)).toHaveTextContent(
      "between them both are drawn",
    );
    expect(screen.queryByRole("button", { name: /^Show circles/ })).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "Start “Circles” at zoom 11" }));
    expect(held.drawing("d2").minZoom).toBe(11);
    expect(screen.getByText(/“Circles” is drawn from there on/).parentElement).toHaveFocus();
  });

  it("says when neither is drawn, and when the heat map has no end", async () => {
    const circles = { ...defaultDrawing("point", "d2", "Circles"), minZoom: 9 };
    const held = open("Point", modelOf(heat({ maxZoom: 7 }), circles));
    expect(screen.getByText(/between them neither is drawn/)).toBeInTheDocument();
    await userEvent.clear(screen.getByLabelText("Until zoom"));
    await userEvent.tab();
    await userEvent.click(screen.getByRole("button", { name: "End the heat map at zoom 9" }));
    expect(held.drawing().maxZoom).toBe(9);
  });

  it("weighs by a field over the range of its values", async () => {
    stubFetch({
      [`GET /api/layers/${layerOf("Point").id}/attributes/floors/stats`]: {
        body: {
          attribute: attributes[2],
          count: 9,
          nulls: 0,
          values: [],
          numeric: { min: 1, max: 40, breaks: { equalInterval: [], quantile: [] } },
        },
      },
    });
    const held = open("Point", modelOf(heat()));
    expect(headings()).toEqual(["What it draws", "Heat", "Close by", "Labels"]);
    await userEvent.click(screen.getByRole("checkbox", { name: /Weight from a field/ }));
    await pick("Weight field", "floors (integer)");
    await waitFor(() =>
      expect(held.drawing().heat).toMatchObject({ weightAttribute: "floors", min: 1, max: 40 }),
    );
    expect(screen.getByText(/The data goes from 1 to 40/)).toHaveTextContent(
      "A feature without a value counts nothing.",
    );
    await pick("Colour ramp", "Viridis");
    expect(held.drawing().heat?.ramp).toBe("viridis");
  });

  it("adds circles from a zoom on, which are edited next, and then says so", async () => {
    const held = open("Point", modelOf(heat()));
    await userEvent.click(screen.getByRole("button", { name: "Show circles from zoom 9" }));
    expect(held.model.drawings).toMatchObject([
      { name: "Circles", minZoom: 9 },
      { name: "Heat map", maxZoom: 9 },
    ]);
    expect(screen.getByLabelText("Name")).toHaveValue("Circles");
    // The button is gone: the focus is on the new drawing's in the list.
    expect(screen.getByRole("button", { name: "Edit Circles" })).toHaveFocus();
    await userEvent.click(screen.getByRole("button", { name: "Edit Heat map" }));
    expect(screen.queryByRole("button", { name: /Show circles/ })).toBeNull();
    expect(screen.getByText(/The heat map ends at zoom 9, and “Circles”/)).toBeInTheDocument();
  });

  it("says why it can't, when the style is full", () => {
    const more = Array.from({ length: MAX_DRAWINGS - 1 }, (_, index) =>
      defaultDrawing("point", `d${index + 2}`, `More ${index}`),
    );
    open("Point", modelOf(heat(), ...more));
    expect(screen.getByRole("button", { name: "Show circles from zoom 9" })).toHaveAttribute(
      "aria-disabled",
      "true",
    );
    expect(screen.getByText(/Delete one to make room/)).toBeInTheDocument();
  });
});
