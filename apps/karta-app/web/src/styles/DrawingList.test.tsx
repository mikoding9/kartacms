/** The style form with several drawings (D-229): the list, and what a drawing has of its own. */
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { makeLayer } from "../test/utils.tsx";
import {
  addDrawing,
  type Drawing,
  defaultDrawing,
  defaultModel,
  type EditorModel,
  type GeometryFamily,
  MAX_DRAWINGS,
  modelOf,
} from "./model.ts";
import { VisualEditor } from "./VisualEditor.tsx";

const towns = makeLayer({
  geometryType: "Point",
  primaryKey: "id",
  geometryColumn: "geom",
  attributes: [
    { name: "id", type: "integer" },
    { name: "name", type: "text" },
    { name: "pop", type: "integer" },
    { name: "geom", type: "geometry" },
  ],
});

/** The form over a model it changes, as the style editor holds it. */
function open(start: EditorModel, { family = "point" as GeometryFamily, layer = towns } = {}) {
  const held = {
    model: start,
    hidden: new Set<string>(),
    names: () => held.model.drawings.map((drawing) => drawing.name),
    ids: () => held.model.drawings.map((drawing) => drawing.id),
    drawing: (id: string) => held.model.drawings.find((item) => item.id === id) as Drawing,
  };
  const editor = () => (
    <VisualEditor
      layer={layer}
      family={family}
      model={held.model}
      fonts={["Noto Sans Regular"]}
      disabled={false}
      hidden={held.hidden}
      onHide={(id, hide) => {
        held.hidden = new Set(held.hidden);
        if (hide) held.hidden.add(id);
        else held.hidden.delete(id);
        view.rerender(editor());
      }}
      onChange={(update) => {
        held.model = update(held.model);
        view.rerender(editor());
      }}
    />
  );
  const view = render(editor());
  return held;
}

const two = () =>
  modelOf(
    { ...defaultDrawing("point", "d2", "Dot"), color: "#dc2626" },
    { ...defaultDrawing("point", "main", "Ring"), color: "#ffffff", radius: 9 },
  );
const list = () => screen.getByRole("list", { name: "Drawings, the top one first" });
const rows = () =>
  within(list())
    .getAllByRole("listitem")
    .map((item) => item.getAttribute("aria-label"));
const button = (name: string | RegExp) => screen.getByRole("button", { name });

afterEach(() => vi.unstubAllGlobals());

describe("a style with one drawing", () => {
  it("looks as it did: no list, no name, only a way to add a drawing", () => {
    open(defaultModel("point"));
    expect(screen.queryByRole("list", { name: /Drawings/ })).toBeNull();
    expect(screen.queryByRole("heading", { name: /This drawing/ })).toBeNull();
    expect(screen.queryByLabelText("Name")).toBeNull();
    expect(screen.queryByText("Which features")).toBeNull();
    expect(
      screen.getAllByRole("heading", { level: 3 }).map((heading) => heading.textContent),
    ).toEqual(["Colour by", "Appearance", "Size", "Icon", "Labels"]);
    expect(button("Add a drawing")).toBeEnabled();
    expect(screen.getByText(/a glow under a line, a white edge/)).toBeInTheDocument();
  });

  it("gets the list with the second drawing, which is on top and the one being edited", async () => {
    const held = open(defaultModel("point"));
    await userEvent.click(button("Add a drawing"));
    expect(held.ids()).toEqual(["d2", "main"]);
    expect(rows()).toEqual(["Drawing 2", "Drawing 1"]);
    expect(screen.getByText(/The first in the list is drawn on top/)).toBeInTheDocument();
    expect(button("Edit Drawing 2")).toHaveAttribute("aria-pressed", "true");
    expect(button("Edit Drawing 1")).toHaveAttribute("aria-pressed", "false");
    expect(screen.getByRole("heading", { name: "This drawing: Drawing 2" })).toBeInTheDocument();
    expect(screen.getByLabelText("Name")).toHaveValue("Drawing 2");
    // The new one starts as a plain drawing; the first is as it was.
    expect(held.drawing("d2")).toEqual(defaultDrawing("point", "d2", "Drawing 2"));
    expect(held.drawing("main")).toEqual(defaultDrawing("point"));
  });

  it("keeps what only this section shows in sight when one drawing is left", async () => {
    const held = open(modelOf({ ...defaultDrawing("point"), minZoom: 5 }));
    expect(screen.queryByRole("list", { name: /Drawings/ })).toBeNull();
    expect(screen.getByRole("heading", { name: "This drawing" })).toBeInTheDocument();
    expect(screen.queryByLabelText("Name")).toBeNull();
    const from = screen.getByLabelText("Drawn from zoom");
    expect(from).toHaveValue("5");
    await userEvent.clear(from);
    await waitFor(() => expect(held.drawing("main").minZoom).toBeNull());
    // Nothing of its own is left: the form is the simple one again.
    await waitFor(() => expect(screen.queryByRole("heading", { name: "This drawing" })).toBeNull());
  });
});

describe("the list of drawings", () => {
  it("edits the chosen drawing and leaves the others alone", async () => {
    const held = open(two());
    expect(screen.getByLabelText("Circle colour")).toHaveValue("#dc2626");
    await userEvent.click(button("Edit Ring"));
    expect(screen.getByRole("heading", { name: "This drawing: Ring" })).toBeInTheDocument();
    const colour = screen.getByLabelText("Circle colour");
    expect(colour).toHaveValue("#ffffff");
    await userEvent.clear(colour);
    await userEvent.type(colour, "#000000");
    await waitFor(() => expect(held.drawing("main").color).toBe("#000000"));
    expect(held.drawing("d2").color).toBe("#dc2626");
    expect(held.ids()).toEqual(["d2", "main"]);
  });

  it("renames a drawing, in the list too", async () => {
    const held = open(two());
    const name = screen.getByLabelText("Name");
    await userEvent.clear(name);
    await userEvent.type(name, "Capitals");
    expect(held.names()).toEqual(["Capitals", "Ring"]);
    expect(rows()).toEqual(["Capitals", "Ring"]);
    expect(button("Edit Capitals")).toHaveAttribute("aria-pressed", "true");
    expect(name).toHaveAttribute("maxlength", "60");
    // Without a name it can still be told apart and chosen.
    await userEvent.clear(name);
    expect(held.names()).toEqual(["", "Ring"]);
    expect(button("Edit Drawing without a name")).toBeInTheDocument();
  });

  it("moves a drawing with the buttons and with the keyboard, and says so", async () => {
    const held = open(two());
    expect(button("Move Dot up")).toBeDisabled();
    expect(button("Move Ring down")).toBeDisabled();
    await userEvent.click(button("Move Dot down"));
    expect(held.ids()).toEqual(["main", "d2"]);
    expect(rows()).toEqual(["Ring", "Dot"]);
    expect(screen.getByText("Dot moved to position 2 of 2.")).toBeInTheDocument();
    // The drawing being edited is still the same one.
    expect(button("Edit Dot")).toHaveAttribute("aria-pressed", "true");

    button("Reorder Dot").focus();
    await userEvent.keyboard("{Alt>}{ArrowUp}{/Alt}");
    expect(held.ids()).toEqual(["d2", "main"]);
    expect(screen.getByText("Dot moved to position 1 of 2.")).toBeInTheDocument();
  });

  it("copies a drawing above it and edits the copy", async () => {
    const held = open(two());
    await userEvent.click(button("Duplicate Ring"));
    expect(held.names()).toEqual(["Dot", "Ring copy", "Ring"]);
    expect(held.ids()).toEqual(["d2", "d3", "main"]);
    expect(held.drawing("d3")).toMatchObject({ color: "#ffffff", radius: 9 });
    expect(button("Edit Ring copy")).toHaveAttribute("aria-pressed", "true");
  });

  it("deletes a drawing; with one left, the list goes and the last can't be deleted", async () => {
    const held = open(addDrawing(two(), "point").model);
    expect(rows()).toEqual(["Drawing 3", "Dot", "Ring"]);
    await userEvent.click(button("Delete Drawing 3"));
    expect(held.names()).toEqual(["Dot", "Ring"]);
    // The first of what is left is edited.
    expect(button("Edit Dot")).toHaveAttribute("aria-pressed", "true");
    await userEvent.click(button("Delete Dot"));
    expect(held.ids()).toEqual(["main"]);
    expect(screen.queryByRole("list", { name: /Drawings/ })).toBeNull();
    expect(screen.queryByRole("button", { name: /^Delete/ })).toBeNull();
    expect(screen.getByLabelText("Circle colour")).toHaveValue("#ffffff");
  });

  it("hides a drawing on the preview only: nothing in the model says so", async () => {
    const held = open(two());
    const before = JSON.stringify(held.model);
    await userEvent.click(button("Hide Ring on the preview"));
    expect([...held.hidden]).toEqual(["main"]);
    expect(JSON.stringify(held.model)).toBe(before);
    expect(button("Show Ring on the preview")).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByText(/hidden on this preview only/)).toBeInTheDocument();
    await userEvent.click(button("Show Ring on the preview"));
    expect(held.hidden.size).toBe(0);
    // A deleted drawing is not kept as hidden.
    await userEvent.click(button("Hide Dot on the preview"));
    await userEvent.click(button("Delete Dot"));
    expect(held.hidden.size).toBe(0);
  });

  it(`takes ${MAX_DRAWINGS} drawings and no more`, () => {
    let model = defaultModel("point");
    for (let count = 1; count < MAX_DRAWINGS; count += 1) model = addDrawing(model, "point").model;
    open(model);
    expect(rows()).toHaveLength(MAX_DRAWINGS);
    expect(button("Add a drawing")).toBeDisabled();
    expect(button("Duplicate Drawing 1")).toBeDisabled();
    expect(screen.getByText(/A style has 8 drawings at most\./)).toBeInTheDocument();
  });

  it("has no eye where there is no preview of its own", () => {
    render(
      <VisualEditor
        layer={towns}
        family="point"
        model={two()}
        fonts={[]}
        disabled={false}
        onChange={() => {}}
      />,
    );
    expect(screen.queryByRole("button", { name: /on the preview/ })).toBeNull();
  });

  it("can be read but not changed by someone who can't manage the style", () => {
    render(
      <VisualEditor
        layer={towns}
        family="point"
        model={two()}
        fonts={[]}
        disabled
        onChange={() => {}}
      />,
    );
    for (const name of [
      "Add a drawing",
      "Move Dot down",
      "Duplicate Dot",
      "Delete Dot",
      "Only some…",
    ]) {
      expect(button(name)).toBeDisabled();
    }
    expect(screen.getByLabelText("Name")).toBeDisabled();
    // Looking at another drawing changes nothing.
    expect(button("Edit Ring")).toBeEnabled();
  });
});

describe("what a drawing has of its own", () => {
  it("draws only some features, by a filter built as on a map", async () => {
    const held = open(two());
    expect(screen.getByText("All of them.")).toBeInTheDocument();
    await userEvent.click(button("Only some…"));
    const dialog = await screen.findByRole("dialog", { name: "Which features “Dot” draws" });
    expect(within(dialog).getByText("All features.")).toBeInTheDocument();
    await userEvent.click(within(dialog).getByRole("button", { name: "Add filter" }));
    // The geometry is nothing to filter by.
    expect(screen.queryByRole("menuitem", { name: "geom" })).toBeNull();
    await userEvent.click(await screen.findByRole("menuitem", { name: "pop" }));
    const apply = within(dialog).getByRole("button", { name: "Apply" });
    expect(apply).toBeDisabled();
    await userEvent.type(within(dialog).getByRole("textbox", { name: "Filter pop" }), "5000");
    await userEvent.click(apply);
    await waitFor(() => expect(held.drawing("d2").filter).not.toBeNull());
    expect(held.drawing("d2").filter).toMatchObject({ attr: "pop", value: 5000 });
    expect(held.drawing("main").filter).toBeNull();
    expect(screen.getByText(/^Only where pop /)).toBeInTheDocument();
    expect(within(list()).getByLabelText("filtered")).toBeInTheDocument();

    await userEvent.click(button("Draw all"));
    expect(held.drawing("d2").filter).toBeNull();
    expect(screen.getByText("All of them.")).toBeInTheDocument();
  });

  it("says when a filter names a field the layer no longer has", () => {
    open(
      modelOf(
        { ...defaultDrawing("point", "d2", "Dot"), filter: { attr: "gone", op: "eq", value: "a" } },
        defaultDrawing("point"),
      ),
    );
    expect(screen.getByRole("alert")).toHaveTextContent(
      "The layer no longer has “gone”, so this drawing shows none of its features.",
    );
  });

  it("can't filter a remote layer, whose attributes aren't known", () => {
    open(two(), { layer: { ...towns, sourceType: "remote" } });
    expect(button("Only some…")).toBeDisabled();
    expect(screen.getByText(/attributes of a remote layer aren't known/)).toBeInTheDocument();
  });

  it("is drawn from a zoom until a zoom, each empty for no limit", async () => {
    const held = open(two());
    const from = screen.getByLabelText("Drawn from zoom");
    const until = screen.getByLabelText("Until zoom");
    expect(from).toHaveValue("");
    await userEvent.type(from, "7");
    await waitFor(() => expect(held.drawing("d2").minZoom).toBe(7));
    await userEvent.type(until, "5");
    await waitFor(() => expect(held.drawing("d2").maxZoom).toBe(5));
    expect(screen.getByText(/second zoom must be above the first/)).toBeInTheDocument();
    await userEvent.clear(until);
    await waitFor(() => expect(held.drawing("d2").maxZoom).toBeNull());
    expect(screen.getByText(/Empty for no limit/)).toBeInTheDocument();
    expect(held.drawing("main")).not.toHaveProperty("minZoom");
  });

  it("is in the legend or not", async () => {
    const held = open(two());
    const inLegend = screen.getByRole("switch", { name: "In the legend" });
    expect(inLegend).toBeChecked();
    await userEvent.click(inLegend);
    expect(held.drawing("d2").legend).toBe(false);
    expect(held.drawing("main").legend).toBe(true);
  });

  it("may draw labels only: then it has no colours, sizes or icon to set", async () => {
    const held = open(two());
    await userEvent.click(screen.getByRole("radio", { name: /Only labels/ }));
    expect(held.drawing("d2").mark).toBe("none");
    const headings = () =>
      screen.getAllByRole("heading", { level: 3 }).map((heading) => heading.textContent);
    expect(headings()).toEqual(["Drawings", "This drawing: Dot", "Labels"]);
    expect(screen.getByRole("switch", { name: "In the legend" })).toHaveAttribute(
      "aria-disabled",
      "true",
    );
    await userEvent.click(screen.getByRole("checkbox", { name: "Show labels" }));
    expect(held.drawing("d2").label).toMatchObject({ attribute: "id" });
    // The other drawing still draws the features.
    await userEvent.click(button("Edit Ring"));
    expect(headings()).toEqual([
      "Drawings",
      "This drawing: Ring",
      "Colour by",
      "Appearance",
      "Size",
      "Icon",
      "Labels",
    ]);
  });
});
