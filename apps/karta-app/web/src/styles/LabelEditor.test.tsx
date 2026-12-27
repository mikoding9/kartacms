/** The style form's Labels section (D-231). */
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import { makeLayer } from "../test/utils.tsx";
import { chooseOption } from "../ui/testing.ts";
import {
  BUNDLED_FONTS,
  type Drawing,
  defaultDrawing,
  defaultLabel,
  type EditorModel,
  type GeometryFamily,
  type LabelSettings,
  modelOf,
} from "./model.ts";
import { VisualEditor } from "./VisualEditor.tsx";

const layer = makeLayer({
  geometryType: "Point",
  primaryKey: "karta_fid",
  attributes: [
    { name: "karta_fid", type: "bigint" },
    { name: "geom", type: "geometry" },
    { name: "kind", type: "text" },
    { name: "name", type: "text" },
    { name: "pop", type: "integer" },
  ],
});
const plain = defaultLabel("name", ["Noto Sans Regular"]);

function open(
  family: GeometryFamily,
  change: Partial<Drawing> = {},
  { disabled = false, fonts = ["Noto Sans Bold", "Noto Sans Regular"] } = {},
) {
  const held = {
    model: modelOf({ ...defaultDrawing(family), ...change }) as EditorModel,
    get label(): LabelSettings | null {
      return (this.model.drawings[0] as Drawing).label;
    },
  };
  const editor = () => (
    <VisualEditor
      layer={layer}
      family={family}
      model={held.model}
      fonts={fonts}
      disabled={disabled}
      onChange={(update) => {
        held.model = update(held.model);
        view.rerender(editor());
      }}
    />
  );
  const view = render(editor());
  return held;
}
const select = (name: string) => screen.getByRole("combobox", { name });
/** What a list offers; it is closed again. */
async function optionTexts(combobox: HTMLElement): Promise<(string | null)[]> {
  await userEvent.click(combobox);
  const options = (await screen.findAllByRole("option")).map((option) => option.textContent);
  await userEvent.keyboard("{Escape}");
  return options;
}
const more = () => userEvent.click(screen.getByRole("button", { name: "More for labels" }));

describe("the Labels section", () => {
  it("says so where the basemap shortens the list of fonts", () => {
    open("point", { label: plain });
    expect(select("Font")).toHaveAccessibleDescription(/the fonts of the basemap shown here/);
  });

  it("says nothing of the basemap where every bundled font is there", () => {
    open("point", { label: plain }, { fonts: ["My font", ...BUNDLED_FONTS] });
    expect(select("Font")).not.toHaveAccessibleDescription(/basemap/);
  });

  it("starts on a name, in the regular font, and never on the feature id", async () => {
    const held = open("point");
    await userEvent.click(screen.getByRole("checkbox", { name: "Show labels" }));
    // The bold one is the first that has loaded.
    expect(held.label).toMatchObject({ attribute: "name", font: "Noto Sans Regular" });
    expect(await optionTexts(select("Label field"))).toEqual(["kind", "name", "pop"]);
  });

  it("shows the common choices, and folds the rest away until it is used", async () => {
    open("point", { label: plain });
    expect(select("Label place")).toBeInTheDocument();
    expect(screen.queryByRole("checkbox", { name: "Capitals" })).toBeNull();
    await more();
    expect(screen.getByRole("checkbox", { name: "Capitals" })).toBeInTheDocument();
  });

  it("is open where one of the folded settings is used, or nothing can be opened", () => {
    open("point", { label: { ...plain, capitals: true } });
    expect(screen.getByRole("checkbox", { name: "Capitals" })).toBeChecked();
  });

  it("is open for someone who can't change the style", () => {
    open("point", { label: plain }, { disabled: true });
    expect(screen.getByRole("checkbox", { name: "Capitals" })).toHaveAttribute(
      "aria-disabled",
      "true",
    );
  });

  it("offers the places a geometry has, with a distance where there is one", async () => {
    const held = open("line", { label: plain });
    expect(screen.queryByLabelText("Distance (px)")).toBeNull();
    expect(await optionTexts(select("Label place"))).toHaveLength(8);
    await chooseOption(select("Label place"), "Along the line, above it");
    expect(held.label).toMatchObject({ place: "line-above", distance: 2 });
    expect(screen.getByLabelText("Distance (px)")).toBeInTheDocument();
    await chooseOption(select("Label place"), "Along the line, on it");
    // As it was: a plain label has no settings of its own.
    expect(held.label).toEqual(plain);
    await chooseOption(select("Label place"), "Level, on its middle");
    expect(held.label).toEqual({ ...plain, place: "center" });
  });

  it("offers no place along a line for points and polygons", async () => {
    const held = open("polygon", { label: plain });
    expect(await optionTexts(select("Label place"))).toEqual([
      "In the middle",
      "Above",
      "Below",
      "To the left",
      "To the right",
    ]);
    await chooseOption(select("Label place"), "Above");
    await chooseOption(select("Label place"), "In the middle");
    expect(held.label).toEqual(plain);
  });

  it("keeps an earlier version's label as it is until its place or distance is changed", async () => {
    const held = open("point", { label: plain });
    // 1.2 × 12 px from the point, less the circle of 5 px and its outline of 1.
    expect(screen.getByLabelText("Distance (px)")).toHaveValue("8");
    expect(held.label).toEqual(plain);
    expect(screen.queryByRole("button", { name: "Keep it off the circle" })).toBeNull();
    await chooseOption(select("Label place"), "To the right");
    expect(held.label).toMatchObject({ place: "right", distance: 8 });
  });

  it("offers to take an earlier label off a circle that can grow under it", async () => {
    const held = open("point", { label: plain, zoom: { from: 6, to: 14, factor: 3 } });
    await userEvent.click(screen.getByRole("button", { name: "Keep it off the circle" }));
    expect(held.label).toMatchObject({ place: "below", distance: 4 });
    const field = screen.getByLabelText("Distance (px)");
    expect(field).toHaveFocus();
    expect(field).toHaveAccessibleDescription(/^From the circle's edge/);
    expect(screen.queryByRole("button", { name: "Keep it off the circle" })).toBeNull();
  });

  it("brings the distance back after a place without one", async () => {
    const held = open("point", { label: { ...plain, place: "above", distance: 17 } });
    await chooseOption(select("Label place"), "In the middle");
    expect(held.label).toEqual({ ...plain, place: "center" });
    await chooseOption(select("Label place"), "Below");
    expect(held.label).toMatchObject({ place: "below", distance: 17 });
  });

  it("goes 20 px from a line along it, and keeps a larger stored distance", async () => {
    const held = open("line", { label: { ...plain, place: "line-above", distance: 40 } });
    expect(screen.getByLabelText("Distance (px)")).toHaveValue("40");
    expect(screen.queryByText(/^Between/)).toBeNull();
    await chooseOption(select("Label place"), "Along the line, below it");
    expect(held.label).toMatchObject({ place: "line-below", distance: 40 });
    await chooseOption(select("Label place"), "Level, below its middle");
    await chooseOption(select("Label place"), "Along the line, above it");
    expect(held.label).toMatchObject({ place: "line-above", distance: 20 });
    const field = screen.getByLabelText("Distance (px)");
    await userEvent.clear(field);
    await userEvent.type(field, "35");
    await userEvent.tab();
    expect(field).toHaveValue("20");
    expect(held.label).toMatchObject({ distance: 20 });
  });

  it("sets and takes back a second line, capitals, overlap and the order", async () => {
    const held = open("point", { label: plain });
    await more();
    await chooseOption(select("Second line"), "kind");
    await userEvent.click(screen.getByRole("checkbox", { name: "Capitals" }));
    expect(await optionTexts(select("Which label wins"))).toEqual(["No order", "pop"]);
    await chooseOption(select("Which label wins"), "pop");
    await userEvent.click(screen.getByRole("radio", { name: "Smallest first" }));
    await userEvent.click(screen.getByRole("checkbox", { name: "May overlap others" }));
    expect(held.label).toEqual({
      ...plain,
      secondAttribute: "kind",
      capitals: true,
      sortAttribute: "pop",
      sortOrder: "smallest",
      overlap: true,
    });
    expect(select("Which label is on top")).toBeInTheDocument();

    await chooseOption(select("Which label is on top"), "No order");
    await chooseOption(select("Second line"), "None");
    await userEvent.click(screen.getByRole("checkbox", { name: "Capitals" }));
    await userEvent.click(screen.getByRole("checkbox", { name: "May overlap others" }));
    expect(held.label).toEqual(plain);
  });

  it("marks a second line and an order whose field is gone", () => {
    open("point", { label: { ...plain, secondAttribute: "sub", sortAttribute: "rank" } });
    for (const name of ["sub", "rank"])
      expect(
        screen.getByText(`The layer no longer has “${name}”. Choose another field.`),
      ).toBeInTheDocument();
  });

  it("says so when the map shown may not have the label's font", () => {
    open("point", { label: plain }, { fonts: ["Open Sans Bold"] });
    expect(screen.getByText(/may not have this font/)).toBeInTheDocument();
  });
});
