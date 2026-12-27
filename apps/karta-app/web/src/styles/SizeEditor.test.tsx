/** The style form's Size section: size from a field and growth with zoom. */
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Layer } from "../api/types.ts";
import { makeLayer, stubFetch } from "../test/utils.tsx";
import { chooseOption } from "../ui/testing.ts";
import {
  type Drawing,
  defaultDrawing,
  defaultModel,
  type EditorModel,
  type GeometryFamily,
  modelOf,
} from "./model.ts";
import { grows, sizeAttributes, VisualEditor } from "./VisualEditor.tsx";

const quakes = makeLayer({
  geometryType: "Point",
  primaryKey: "id",
  attributes: [
    { name: "id", type: "integer" },
    { name: "place", type: "text" },
    { name: "mag", type: "double precision" },
    { name: "depth", type: "numeric(6,2)" },
  ],
});
const STATS = `/api/layers/${quakes.id}/attributes/mag/stats`;
const stats = (min: number, max: number) => ({
  body: {
    attribute: { name: "mag", type: "double precision" },
    count: 10,
    nulls: 0,
    values: [],
    numeric: { min, max, breaks: { equalInterval: [], quantile: [] } },
  },
});

/** The form over a model it changes, as the style editor holds it. */
function open(family: GeometryFamily, start: EditorModel = defaultModel(family), layer = quakes) {
  const held = {
    model: start,
    /** The one drawing of the style. */
    get drawing(): Drawing {
      return this.model.drawings[0] as Drawing;
    },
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

afterEach(() => vi.unstubAllGlobals());

describe("size from a field", () => {
  it("offers the numbers the tiles carry: not the integer key", () => {
    expect(sizeAttributes(quakes).map((attribute) => attribute.name)).toEqual(["mag", "depth"]);
    // A key that is no integer is a property like any other.
    const keyed: Layer = { ...quakes, primaryKey: "depth" };
    expect(sizeAttributes(keyed).map((a) => a.name)).toEqual(["id", "mag", "depth"]);
  });

  it("takes the range from the data and lets both ends be changed", async () => {
    stubFetch({ [`GET ${STATS}`]: stats(4.1, 9.1) });
    const held = open("point");
    expect(screen.getByLabelText("Circle radius (px)")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("checkbox", { name: "Size from a field" }));
    // Nothing varies until a field is chosen.
    expect(held.drawing.size).toMatchObject({ attribute: "", radius: [3, 16] });
    expect(screen.queryByLabelText("Circle radius (px)")).toBeNull();
    expect(screen.queryByRole("option", { name: /^id/ })).toBeNull();

    await chooseOption(
      screen.getByRole("combobox", { name: "Size attribute" }),
      "mag (double precision)",
    );
    await waitFor(() =>
      expect(held.drawing.size).toMatchObject({ attribute: "mag", min: 4.1, max: 9.1 }),
    );
    expect(screen.getByText(/The data goes from 4.1 to 9.1\./)).toBeInTheDocument();
    expect(screen.getByText(/Circles are sized by area/)).toBeInTheDocument();
    expect(screen.queryByLabelText("Thinnest line (px)")).toBeNull();

    const largest = screen.getByLabelText("Value drawn largest");
    await userEvent.clear(largest);
    await userEvent.type(largest, "8");
    await waitFor(() => expect(held.drawing.size?.max).toBe(8));
    const radius = screen.getByLabelText("Largest radius (px)");
    await userEvent.clear(radius);
    await userEvent.type(radius, "24");
    await waitFor(() => expect(held.drawing.size?.radius).toEqual([3, 24]));

    await userEvent.click(screen.getByRole("checkbox", { name: "Size from a field" }));
    expect(held.drawing.size).toBeNull();
    expect(screen.getByLabelText("Circle radius (px)")).toBeInTheDocument();
  });

  it("says so when the range has no width", async () => {
    stubFetch({ [`GET ${STATS}`]: stats(5, 5) });
    open("line");
    await userEvent.click(screen.getByRole("checkbox", { name: "Size from a field" }));
    await chooseOption(
      screen.getByRole("combobox", { name: "Size attribute" }),
      "mag (double precision)",
    );
    expect(
      await screen.findByText(/must be greater than the one drawn smallest/),
    ).toBeInTheDocument();
    expect(screen.getByLabelText("Widest line (px)")).toBeInTheDocument();
    expect(screen.queryByLabelText("Largest radius (px)")).toBeNull();
  });

  it("is not offered for polygons, without a number, or for an icon", () => {
    const { unmount } = render(
      <VisualEditor
        layer={quakes}
        family="polygon"
        model={defaultModel("polygon")}
        fonts={[]}
        disabled={false}
        onChange={() => {}}
      />,
    );
    expect(screen.queryByRole("checkbox", { name: "Size from a field" })).toBeNull();
    expect(screen.getByRole("checkbox", { name: "Grow when zooming in" })).toBeInTheDocument();
    unmount();

    const names = makeLayer({
      geometryType: "Point",
      attributes: [{ name: "place", type: "text" }],
    });
    const view = render(
      <VisualEditor
        layer={names}
        family="point"
        model={defaultModel("point")}
        fonts={[]}
        disabled={false}
        onChange={() => {}}
      />,
    );
    expect(screen.getByRole("checkbox", { name: "Size from a field" })).toHaveAttribute(
      "aria-disabled",
      "true",
    );
    expect(screen.getAllByText("Needs a numeric attribute.")[0]).toBeInTheDocument();
    view.unmount();

    stubFetch({ "GET /api/sprite-sets": { body: { spriteSets: [] } } });
    open(
      "point",
      modelOf({ ...defaultDrawing("point"), icon: { set: "default", name: "pin", size: 1 } }),
    );
    expect(screen.queryByRole("checkbox", { name: "Size from a field" })).toBeNull();
    expect(screen.getByText(/An icon has one size/)).toBeInTheDocument();
  });
});

describe("growing with zoom", () => {
  it("names only what the layer's geometry draws", () => {
    expect(grows("polygon", false)).toBe("Outlines are");
    expect(grows("line", false)).toBe("Lines are");
    expect(grows("point", false)).toBe("Circles are");
    expect(grows("point", true)).toBe("Icons are");
    expect(grows("geometry", false)).toBe("Circles, lines and outlines are");
    open("polygon");
    expect(
      screen.getByText("Outlines are drawn larger on a map that is zoomed in."),
    ).toBeInTheDocument();
  });

  it("starts with two zooms and a factor, and explains them", async () => {
    const held = open("line");
    await userEvent.click(screen.getByRole("checkbox", { name: "Grow when zooming in" }));
    expect(held.drawing.zoom).toEqual({ from: 6, to: 14, factor: 3 });
    expect(
      screen.getByText(
        /Up to zoom 6 the sizes are as set here.*from zoom 14 on they are 3\s+times as large/,
      ),
    ).toBeInTheDocument();

    const factor = screen.getByLabelText("Times as large");
    await userEvent.clear(factor);
    await userEvent.type(factor, "2");
    await waitFor(() => expect(held.drawing.zoom?.factor).toBe(2));

    const from = screen.getByLabelText("From zoom");
    await userEvent.clear(from);
    await userEvent.type(from, "16");
    expect(
      await screen.findByText(/second zoom must be greater than the first/),
    ).toBeInTheDocument();

    await userEvent.click(screen.getByRole("checkbox", { name: "Grow when zooming in" }));
    expect(held.drawing.zoom).toBeNull();
  });
});
