/** The style form with several drawings (D-229): the list, and what a drawing has of its own. */
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { Map as MapLibreMap } from "maplibre-gl";
import { afterEach, describe, expect, it, vi } from "vitest";
import { makeLayer } from "../test/utils.tsx";
import { chooseOption } from "../ui/testing.ts";
import { DrawingList } from "./DrawingList.tsx";
import {
  addDrawing,
  type Drawing,
  defaultDrawing,
  defaultLabel,
  defaultModel,
  type EditorModel,
  type GeometryFamily,
  MAX_DRAWINGS,
  modelOf,
} from "./model.ts";
import { PreviewMap } from "./previewTilt.tsx";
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
    ).toEqual(["What it draws", "Colour by", "Appearance", "Size", "Icon", "Labels"]);
    expect(button("Add a drawing")).toBeEnabled();
    expect(screen.getByText(/a glow under a line, a white edge/)).toHaveTextContent(
      "The new drawing is on top. Move it down to draw it under the others, for a glow or an edge.",
    );
  });

  it("has its filter and zooms folded away, and what it draws in view, and no name", async () => {
    const held = open(defaultModel("point"));
    const fold = button("Which features, and from which zoom");
    expect(fold).toHaveAttribute("aria-expanded", "false");
    expect(screen.getByRole("radio", { name: "Only labels" })).toBeInTheDocument();
    expect(screen.getByRole("radio", { name: "The features" })).toBeChecked();
    expect(screen.queryByLabelText("From zoom")).toBeNull();
    await userEvent.click(fold);
    expect(screen.queryByLabelText("Name")).toBeNull();
    // Asked once, not again in here.
    expect(screen.getAllByRole("radio", { name: /Only labels/ })).toHaveLength(1);
    expect(button("Only some…")).toBeEnabled();
    await userEvent.type(screen.getByLabelText("From zoom"), "5");
    await waitFor(() => expect(held.drawing("main").minZoom).toBe(5));
    // No header that follows the scroll: there is one drawing.
    expect(screen.queryByRole("button", { name: "To the list" })).toBeNull();
  });

  it("gets the list with the second drawing, which is on top and the one being edited", async () => {
    const held = open(defaultModel("point"));
    await userEvent.click(button("Add a drawing"));
    expect(held.ids()).toEqual(["d2", "main"]);
    expect(rows()).toEqual(["Drawing 2", "Drawing 1"]);
    // The button that was pressed is gone.
    await waitFor(() => expect(button("Edit Drawing 2")).toHaveFocus());
    expect(screen.getByText(/The first in the list is drawn on top/)).toBeInTheDocument();
    expect(button("Edit Drawing 2")).toHaveAttribute("aria-pressed", "true");
    expect(button("Edit Drawing 1")).toHaveAttribute("aria-pressed", "false");
    expect(screen.getByRole("heading", { name: "This drawing" })).toBeInTheDocument();
    expect(screen.getByLabelText("Name")).toHaveValue("Drawing 2");
    // The new one starts as a plain drawing in another colour, so that it is seen; the first is as it was.
    const { color, ...plain } = held.drawing("d2");
    const { color: below, ...rest } = defaultDrawing("point", "d2", "Drawing 2");
    expect(plain).toEqual(rest);
    expect(color).toMatch(/^#[0-9a-f]{6}$/);
    expect(color).not.toBe(below);
    expect(held.drawing("main")).toEqual(defaultDrawing("point"));
    expect(screen.getByText(/The new drawing is on top\. Move it down/)).toBeInTheDocument();
    // A third one differs from both below it.
    await userEvent.click(button("Add a drawing"));
    expect(new Set(held.model.drawings.map((drawing) => drawing.color)).size).toBe(3);
  });

  it("opens the folded settings when one of them is used", () => {
    open(modelOf({ ...defaultDrawing("point"), minZoom: 5 }));
    expect(screen.queryByRole("list", { name: /Drawings/ })).toBeNull();
    expect(button("Which features, and from which zoom")).toHaveAttribute("aria-expanded", "true");
    expect(screen.queryByLabelText("Name")).toBeNull();
    expect(screen.getByLabelText("From zoom")).toHaveValue("5");
  });
});

describe("a heat map or raised shapes as the only drawing", () => {
  it("is said outside the fold, which stays closed", () => {
    open(modelOf({ ...defaultDrawing("point"), mark: "heat" }));
    expect(screen.getByRole("radio", { name: "Heat map" })).toBeChecked();
    expect(button("Which features, and from which zoom")).toHaveAttribute("aria-expanded", "false");
  });

  it("isn't asked outside for lines, which can only have labels instead", () => {
    open(defaultModel("line"), { family: "line" });
    expect(button("What it draws, which features, and from which zoom")).toBeInTheDocument();
    expect(screen.queryByRole("radio", { name: /Only labels/ })).toBeNull();
  });
});

describe("a drawing that the preview's zoom doesn't draw", () => {
  it("says so in the list, from its first zoom on and up to its last", () => {
    let zoom = 8.9;
    const heard = new Set<() => void>();
    const map = {
      getZoom: () => zoom,
      on: (_: string, run: () => void) => heard.add(run),
      off: (_: string, run: () => void) => heard.delete(run),
    } as unknown as MapLibreMap;
    const model = modelOf(
      { ...defaultDrawing("point", "d3", "Always") },
      { ...defaultDrawing("point", "d2", "Close"), minZoom: 9 },
      { ...defaultDrawing("point", "main", "Far"), maxZoom: 9 },
    );
    const set = () => {};
    render(
      <PreviewMap value={map}>
        <DrawingList
          model={model}
          chosen="d3"
          hidden={new Set()}
          fields={null}
          disabled={false}
          onChoose={set}
          onAdd={set}
          onDuplicate={set}
          onRemove={set}
          onMove={set}
        />
      </PreviewMap>,
    );
    const said = () =>
      ["Always", "Close", "Far"].filter((name) =>
        within(screen.getByRole("listitem", { name })).queryByText("Not drawn at this zoom"),
      );
    expect(said()).toEqual(["Close"]);
    expect(button("Edit Close")).toHaveAccessibleDescription("Not drawn at this zoom");
    zoom = 9;
    act(() => {
      for (const run of heard) run();
    });
    expect(said()).toEqual(["Far"]);
  });
});

describe("the list of drawings", () => {
  it("edits the chosen drawing and leaves the others alone", async () => {
    const held = open(two());
    expect(screen.getByLabelText("Circle colour")).toHaveValue("#dc2626");
    await userEvent.click(button("Edit Ring"));
    expect(screen.getByRole("heading", { name: "This drawing" })).toBeInTheDocument();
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
    // In the header that follows the scroll too.
    expect(screen.getByText("Drawing:")).toHaveTextContent("Drawing: Drawing without a name");
  });

  it("numbers drawings of the same name in what their buttons are called", async () => {
    const held = open(
      modelOf(
        defaultDrawing("point", "d3", "Glow"),
        defaultDrawing("point", "d2", "Dot"),
        defaultDrawing("point", "main", "Glow"),
      ),
    );
    expect(rows()).toEqual(["Glow, 1 of 2", "Dot", "Glow, 2 of 2"]);
    for (const name of ["Edit", "Reorder", "Duplicate", "Delete"]) {
      expect(button(`${name} Glow, 1 of 2`)).toBeInTheDocument();
      expect(button(`${name} Glow, 2 of 2`)).toBeInTheDocument();
    }
    // What is seen is the name alone.
    expect(within(list()).getAllByText("Glow")).toHaveLength(2);
    await userEvent.click(button("Delete Glow, 2 of 2"));
    expect(held.ids()).toEqual(["d3", "d2"]);
    expect(rows()).toEqual(["Glow", "Dot"]);
  });

  it("says which drawing is edited in a header that stays in view, with a way back to the list", async () => {
    open(two());
    expect(screen.getByText("Drawing:")).toHaveTextContent("Drawing: Dot");
    expect(screen.getByText("Drawing:").parentElement).toHaveClass("sticky", "top-0");
    await userEvent.click(button("Edit Ring"));
    expect(screen.getByText("Drawing:")).toHaveTextContent("Drawing: Ring");
    const scrolled = vi.fn();
    Element.prototype.scrollIntoView = scrolled;
    await userEvent.click(button("To the list"));
    expect(scrolled).toHaveBeenCalled();
    expect(button("Edit Ring")).toHaveFocus();
  });

  it("marks each drawing that names a field the layer no longer has", () => {
    open(
      modelOf(
        {
          ...defaultDrawing("point", "d3", "Some"),
          filter: { attr: "kind", op: "eq", value: "a" },
        },
        {
          ...defaultDrawing("point", "d2", "Named"),
          label: { ...defaultLabel("title", ["Noto Sans Regular"]) },
        },
        { ...defaultDrawing("point", "main", "Fine"), filter: { attr: "pop", op: "gt", value: 1 } },
      ),
    );
    const marks = within(list()).getAllByRole("img", { name: /which the layer no longer has/ });
    expect(marks.map((mark) => mark.getAttribute("aria-label"))).toEqual([
      "Uses “kind”, which the layer no longer has.",
      "Uses “title”, which the layer no longer has.",
    ]);
    // Said with the drawing's button too, for who doesn't see the mark.
    expect(button("Edit Named")).toHaveAccessibleDescription(
      "Uses “title”, which the layer no longer has.",
    );
    expect(button("Edit Fine")).not.toHaveAttribute("aria-describedby");
  });

  it("says in each section which field is gone", async () => {
    const size = { attribute: "tall", min: 0, max: 9, radius: [3, 16], width: [1, 8] } as const;
    const held = open(
      modelOf({
        ...defaultDrawing("point"),
        kind: "categorized",
        categorized: { attribute: "use", categories: [], otherColor: "#999999" },
        size: { ...size, radius: [3, 16], width: [1, 8] },
        label: defaultLabel("title", ["Noto Sans Regular"]),
      }),
    );
    const told = (name: string) => `The layer no longer has “${name}”. Choose another field.`;
    expect(screen.getByText(told("use"))).toBeInTheDocument();
    expect(screen.getByText(told("tall"))).toBeInTheDocument();
    expect(screen.getByText(told("title"))).toBeInTheDocument();
    await chooseOption(screen.getByRole("combobox", { name: "Label field" }), "name");
    await waitFor(() => expect(held.drawing("main").label?.attribute).toBe("name"));
    expect(screen.queryByText(told("title"))).toBeNull();
  });

  it("marks nothing for a remote layer, whose fields aren't known", () => {
    open(
      modelOf(
        { ...defaultDrawing("point", "d2", "Named"), label: defaultLabel("title", ["A"]) },
        defaultDrawing("point"),
      ),
      { layer: { ...towns, sourceType: "remote" } },
    );
    expect(within(list()).queryByRole("img", { name: /no longer has/ })).toBeNull();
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
    expect(rows()).toEqual(["Drawing 1", "Dot", "Ring"]);
    await userEvent.click(button("Delete Drawing 1"));
    expect(held.names()).toEqual(["Dot", "Ring"]);
    // The row that took its place is edited, and has the focus the deleted button had.
    expect(button("Edit Dot")).toHaveAttribute("aria-pressed", "true");
    await waitFor(() => expect(button("Edit Dot")).toHaveFocus());
    await userEvent.click(button("Delete Dot"));
    expect(held.ids()).toEqual(["main"]);
    expect(screen.queryByRole("list", { name: /Drawings/ })).toBeNull();
    expect(screen.queryByRole("button", { name: /^Delete/ })).toBeNull();
    expect(screen.getByLabelText("Circle colour")).toHaveValue("#ffffff");
    // The list is gone: the focus is on the way to get it back.
    await waitFor(() => expect(button("Add a drawing")).toHaveFocus());
  });

  it("puts the focus on the row above when the last row is deleted, and leaves the edited one", async () => {
    const held = open(addDrawing(two(), "point").model);
    expect(button("Edit Drawing 1")).toHaveAttribute("aria-pressed", "true");
    await userEvent.click(button("Delete Ring"));
    expect(held.names()).toEqual(["Drawing 1", "Dot"]);
    await waitFor(() => expect(button("Edit Dot")).toHaveFocus());
    // Another drawing than the edited one was deleted: the same one is still edited.
    expect(button("Edit Drawing 1")).toHaveAttribute("aria-pressed", "true");
    expect(document.body).not.toHaveFocus();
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

  it(`takes ${MAX_DRAWINGS} drawings and no more`, async () => {
    let model = defaultModel("point");
    for (let count = 1; count < MAX_DRAWINGS; count += 1) model = addDrawing(model, "point").model;
    open(model);
    expect(rows()).toHaveLength(MAX_DRAWINGS);
    // Disabled, but they take the focus and the pointer, so that the tooltip says why.
    const add = button("Add a drawing");
    const copy = button("Duplicate Drawing 1");
    for (const full of [add, copy]) {
      expect(full).toHaveAttribute("aria-disabled", "true");
      expect(full).not.toBeDisabled();
    }
    expect(copy).toHaveAccessibleDescription("A style has 8 drawings at most.");
    const said = () => screen.getAllByText("A style has 8 drawings at most.").length;
    expect(said()).toBe(1);
    await userEvent.hover(copy);
    await waitFor(() => expect(said()).toBe(2));
    await userEvent.unhover(copy);
    await waitFor(() => expect(said()).toBe(1));
    await userEvent.hover(add);
    await waitFor(() => expect(said()).toBe(2));
    // And they do nothing.
    await userEvent.click(copy);
    expect(rows()).toHaveLength(MAX_DRAWINGS);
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
    expect(screen.getByText(/fields of a remote layer aren't known/)).toBeInTheDocument();
  });

  it("is drawn from a zoom until a zoom, each empty for no limit", async () => {
    const held = open(two());
    const from = screen.getByLabelText("From zoom");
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
    expect(from).toHaveAccessibleDescription("Drawn from this zoom on.");
    expect(until).toHaveAccessibleDescription("Not drawn from this zoom on.");
    expect(held.drawing("main")).not.toHaveProperty("minZoom");
  });

  it("is in the legend or not", async () => {
    const held = open(two());
    const inLegend = screen.getByRole("switch", { name: "This drawing in the legend" });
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
    expect(headings()).toEqual(["Drawings", "This drawing", "Labels"]);
    expect(screen.getByRole("switch", { name: "This drawing in the legend" })).toHaveAttribute(
      "aria-disabled",
      "true",
    );
    expect(
      screen.getByText(
        "Labels have no row in the legend, so a drawing of only labels is never in it.",
      ),
    ).toBeInTheDocument();
    // Without them it would draw nothing, so they are on.
    expect(screen.getByRole("checkbox", { name: "Show labels" })).toBeChecked();
    expect(held.drawing("d2").label).toMatchObject({ attribute: "name" });
    // They go with the choice, unless someone changed them.
    await userEvent.click(screen.getByRole("radio", { name: /The features/ }));
    expect(held.drawing("d2").label).toBeNull();
    await userEvent.click(screen.getByRole("radio", { name: /Only labels/ }));
    await userEvent.click(screen.getByRole("button", { name: "More for labels" }));
    await userEvent.click(screen.getByRole("checkbox", { name: /Capitals/ }));
    await userEvent.click(screen.getByRole("radio", { name: /The features/ }));
    expect(held.drawing("d2").label).toMatchObject({ attribute: "name", capitals: true });
    await userEvent.click(screen.getByRole("radio", { name: /Only labels/ }));
    // The other drawing still draws the features.
    await userEvent.click(button("Edit Ring"));
    expect(headings()).toEqual([
      "Drawings",
      "This drawing",
      "Colour by",
      "Appearance",
      "Size",
      "Icon",
      "Labels",
    ]);
  });
});
