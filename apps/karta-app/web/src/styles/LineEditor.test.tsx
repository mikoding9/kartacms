/** The style form's line pattern and draw order (D-232). */
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import { makeLayer } from "../test/utils.tsx";
import { chooseOption } from "../ui/testing.ts";
import { patternDash } from "./lines.ts";
import { type Drawing, defaultDrawing, type GeometryFamily, modelOf } from "./model.ts";
import { VisualEditor } from "./VisualEditor.tsx";

const layer = makeLayer({
  primaryKey: "id",
  attributes: [
    { name: "id", type: "integer" },
    { name: "kind", type: "text" },
    { name: "pop", type: "integer" },
    { name: "mag", type: "double precision" },
  ],
});

function open(family: GeometryFamily, start: Partial<Drawing> = {}) {
  const held = {
    model: modelOf({ ...defaultDrawing(family), ...start }),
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

const unfold = (name: RegExp) => userEvent.click(screen.getByRole("button", { name }));
const pick = (group: string, name: string) =>
  userEvent.click(
    within(screen.getByRole("radiogroup", { name: group })).getByRole("radio", { name }),
  );

describe("line patterns", () => {
  it("are folded away until used, and shown for the geometry they fit", async () => {
    open("line");
    expect(screen.queryByRole("radiogroup", { name: "Line pattern" })).toBeNull();
    await unfold(/^Pattern, ends and offset/);
    expect(screen.getByRole("radiogroup", { name: "Line pattern" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /^Outline/ })).toBeNull();
  });

  it("has neither for points", () => {
    open("point");
    expect(screen.queryByRole("button", { name: /offset/ })).toBeNull();
    expect(screen.getByRole("button", { name: "Draw order" })).toBeInTheDocument();
  });

  it("keeps a pattern's look when the ends change, and nothing once all is usual", async () => {
    const held = open("line");
    await unfold(/^Pattern/);
    await pick("Line pattern", "Dots");
    expect(held.drawing.line).toEqual({ dash: patternDash("dots", "round") });
    await pick("Ends", "Flat");
    expect(held.drawing.line).toEqual({ dash: patternDash("dots", "butt"), cap: "butt" });
    expect(screen.getByRole("radio", { name: "Dots" })).toBeChecked();
    await pick("Ends", "Round");
    await pick("Line pattern", "Solid");
    expect(held.drawing.line).toBeNull();
  });

  it("checks lengths while they are typed, and draws the last good ones", async () => {
    const held = open("line", { line: { cap: "butt" } });
    await pick("Line pattern", "Own");
    const field = screen.getByLabelText("Dash and gap lengths");
    await userEvent.clear(field);
    await userEvent.type(field, "6, 3");
    expect(held.drawing.line).toEqual({ dash: [6, 3], cap: "butt" });
    await userEvent.type(field, ", 1");
    expect(field).toBeInvalid();
    expect(screen.getByText(/Lengths go in pairs/)).toBeInTheDocument();
    expect(held.drawing.line?.dash).toEqual([6, 3]);
    // Lengths that are a pattern's stay in the field that they are typed in.
    await userEvent.clear(field);
    await userEvent.type(field, "2, 2");
    expect(held.drawing.line?.dash).toEqual([2, 2]);
    expect(field).toHaveValue("2, 2");
  });

  it("sets a polygon's outline, and warns of what tiles can't hold", async () => {
    const held = open("polygon");
    await unfold(/^Outline: pattern/);
    await pick("Outline pattern", "Short dashes");
    expect(held.drawing.outline).toEqual({ dash: [2, 2] });
    expect(screen.getByText(/two polygons share a border/)).toBeInTheDocument();
    const offset = screen.getByLabelText("Offset inwards (px)");
    await userEvent.clear(offset);
    await userEvent.type(offset, "12");
    expect(held.drawing.outline).toMatchObject({ offset: 12 });
    expect(screen.getByText(/edges of map tiles/)).toBeInTheDocument();
    expect(held.drawing).not.toHaveProperty("line");
  });
});

describe("draw order", () => {
  const field = () => screen.getByRole("combobox", { name: "Which features lie on top" });

  it("orders by a number field", async () => {
    const held = open("polygon");
    await unfold(/^Draw order/);
    expect(field()).toHaveTextContent("As the data has them");
    await chooseOption(field(), "pop (integer)");
    expect(held.drawing.order).toEqual({ attribute: "pop", top: "small" });
    await pick("On top", "Large values");
    expect(held.drawing.order).toEqual({ attribute: "pop", top: "large" });
    await chooseOption(field(), "As the data has them");
    expect(held.drawing.order).toBeNull();
  });

  it("starts with what the size gives circles, which a choice replaces", async () => {
    const size = { attribute: "mag", min: 0, max: 9, radius: [3, 16], width: [1, 8] };
    const held = open("point", { size } as Partial<Drawing>);
    expect(screen.getByText(/small ones are drawn over large ones/)).toBeInTheDocument();
    await unfold(/^Draw order/);
    expect(field()).toHaveTextContent("Small circles, from their size");
    expect(screen.getByRole("radio", { name: "Small values" })).toBeChecked();
    expect(held.drawing).not.toHaveProperty("order");
    await pick("On top", "Large values");
    expect(held.drawing.order).toEqual({ attribute: "mag", top: "large" });
    expect(screen.queryByText(/small ones are drawn over large ones/)).toBeNull();
    // Back to what the size gives: nothing of its own is kept.
    await pick("On top", "Small values");
    expect(held.drawing.order).toBeNull();
    await chooseOption(field(), "As the data has them");
    expect(held.drawing.order).toEqual({ attribute: "", top: "small" });
  });

  it("says when its field is gone", () => {
    open("line", { order: { attribute: "floors", top: "large" } });
    expect(screen.getByText(/no longer has “floors”/)).toBeInTheDocument();
  });
});
