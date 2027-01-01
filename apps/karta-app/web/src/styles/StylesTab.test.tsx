import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Route } from "wouter";
import polygonStyle from "../../../../../packages/schemas/styles/polygon.json";
import type { Style, StyleLayer, StyleSpec } from "../api/types.ts";
import { LayerDetailPage } from "../layers/LayerDetailPage.tsx";
import { makeLayer, renderAt, type StubRoutes, stubFetch, UNMANAGED } from "../test/utils.tsx";
import { chooseOption } from "../ui/testing.ts";
import { defaultDrawing, EDITOR_KEY, modelOf, modelToSpec } from "./model.ts";

const paintOf = (layer: StyleLayer | undefined) => (layer?.paint ?? {}) as Record<string, unknown>;

const user = vi.hoisted(() => ({ canAdminister: true }));
vi.mock("../auth/RequireSession.tsx", () => ({
  useCurrentUser: () => ({
    id: "u1",
    email: "a@example.org",
    name: "A",
    role: user.canAdminister ? "admin" : "viewer",
    abilities: user.canAdminister ? ["administer", "manage_layers", "edit_features"] : [],
    teams: user.canAdminister ? [] : [{ id: "t-field", name: "Field" }],
  }),
}));

// The map is MapLibre in the app; here it shows what it was given.
const mapProps = vi.hoisted(() => ({ preview: null as StyleLayer[] | null }));
vi.mock("../map/LayerMap.tsx", async () => {
  const { useEffect } = await import("react");
  return {
    LayerMap: ({
      slug,
      styleId,
      previewLayers,
      onStyleLoad,
    }: {
      slug: string;
      styleId?: string;
      previewLayers?: StyleLayer[] | null;
      onStyleLoad?: (style: unknown) => void;
    }) => {
      mapProps.preview = previewLayers ?? null;
      useEffect(() => {
        onStyleLoad?.({
          version: 8,
          sources: {},
          layers: [],
          metadata: { "karta:fonts": ["Noto Sans Regular", "Open Sans Bold"] },
        });
      }, []);
      return (
        <div data-testid="layer-map">
          map {slug} {styleId}
        </div>
      );
    },
  };
});

const layer = makeLayer({
  geometryType: "MultiPolygon",
  attributes: [
    { name: "id", type: "integer" },
    { name: "name", type: "text" },
    { name: "pop", type: "bigint" },
  ],
  defaultStyleId: "s-default",
});
const LAYER = `/api/layers/${layer.id}`;
const STYLES = `${LAYER}/styles`;

function makeStyle(overrides: Partial<Style> & Pick<Style, "id" | "name" | "spec">): Style {
  return {
    layerId: layer.id,
    isDefault: false,
    usedBy: 0,
    createdAt: "2026-12-01T10:00:00Z",
    updatedAt: "2026-12-01T10:00:00Z",
    ...overrides,
  };
}

const visualModel = { ...defaultDrawing("polygon"), color: "#ff0000" };
const STARTING = makeStyle({
  id: "s-default",
  name: "Default",
  isDefault: true,
  spec: polygonStyle as StyleSpec,
});
const VISUAL = makeStyle({
  id: "s-visual",
  name: "Red",
  spec: modelToSpec(modelOf(visualModel), "polygon"),
});
const EXPRESSION = makeStyle({
  id: "s-expr",
  name: "By colour attribute",
  spec: { layers: [{ id: "fill", type: "fill", paint: { "fill-color": ["get", "colour"] } }] },
});

beforeEach(() => {
  user.canAdminister = true;
  mapProps.preview = null;
});
afterEach(() => {
  vi.unstubAllGlobals();
});

function renderStyles(path: string, routes: StubRoutes = {}) {
  const stub = stubFetch({
    [`GET ${LAYER}`]: { body: { layer: user.canAdminister ? layer : { ...layer, ...UNMANAGED } } },
    [`GET ${STYLES}`]: { body: { styles: [STARTING, EXPRESSION, VISUAL] } },
    ...routes,
  });
  const rendered = renderAt(
    path,
    <Route path="/layers/:id/styles/:styleId?">
      {(params) => <LayerDetailPage id={params.id} tab="styles" styleId={params.styleId} />}
    </Route>,
  );
  return { ...stub, ...rendered };
}

const styleList = () => screen.findByRole("list", { name: "Styles of this layer" });

const openMenu = async () => {
  await userEvent.click(screen.getByRole("button", { name: "Style actions" }));
  await screen.findByRole("menu");
};
const chooseAction = async (name: string) => {
  await openMenu();
  await userEvent.click(screen.getByRole("menuitem", { name }));
};

describe("Styles tab", () => {
  it("lists the styles with the default marked and opens the default", async () => {
    renderStyles(`/layers/${layer.id}/styles`);
    const list = await styleList();
    const items = within(list).getAllByRole("link");
    expect(items.map((item) => item.textContent)).toEqual([
      "Default (default)",
      "By colour attribute",
      "Red",
    ]);
    expect(items[0]).toHaveAttribute("aria-current", "page");
    const sections = screen.getByRole("navigation", { name: "Layer sections" });
    expect(within(sections).getByRole("link", { name: "Styles" })).toHaveAttribute(
      "aria-current",
      "page",
    );
    // Layers › layer › Styles › the open style (D-145).
    const trail = screen.getByRole("navigation", { name: "Breadcrumb" });
    expect(
      within(trail)
        .getAllByRole("listitem")
        .map((item) => item.textContent),
    ).toEqual(["Layers", layer.title, "Styles", "Default"]);
    expect(await screen.findByTestId("layer-map")).toHaveTextContent("s-default");
    // The starting style has no visual settings; they are read from its layers.
    expect(screen.getByText(/they were read from its layers/)).toBeInTheDocument();
    expect(screen.getByLabelText("Fill colour")).toHaveValue("#2563eb");
    expect(screen.getByRole("button", { name: "Save style" })).toBeDisabled();
    // Disabled but focusable, so its tooltip can say why (Base UI Button).
    // The menu says why the default cannot be deleted.
    await openMenu();
    const remove = screen.getByRole("menuitem", { name: /^Delete/ });
    expect(remove).toHaveAttribute("aria-disabled", "true");
    expect(remove).toHaveTextContent("Make another style the default first.");
  });

  it("is read-only for non-admins", async () => {
    user.canAdminister = false;
    renderStyles(`/layers/${layer.id}/styles/s-visual`);
    await screen.findByRole("heading", { name: "Red" });
    expect(screen.queryByRole("button", { name: "New style" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Save style" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Style actions" })).not.toBeInTheDocument();
    expect(screen.getByLabelText("Fill colour")).toBeDisabled();
  });

  it("creates a style and opens it", async () => {
    const created = makeStyle({ id: "s-new", name: "Night", spec: polygonStyle as StyleSpec });
    const { calls, current } = renderStyles(`/layers/${layer.id}/styles`, {
      [`POST ${STYLES}`]: { status: 201, body: { style: created } },
    });
    await styleList();
    await userEvent.click(screen.getByRole("button", { name: "New style" }));
    await userEvent.type(await screen.findByLabelText("Style name"), "Night");
    await userEvent.click(screen.getByRole("button", { name: "Create" }));
    await waitFor(() => expect(current()).toBe(`/layers/${layer.id}/styles/s-new`));
    expect(calls.find((call) => call.method === "POST")?.body).toEqual({ name: "Night" });
    expect(await screen.findByRole("heading", { name: "Night" })).toBeInTheDocument();
  });

  it("duplicates the open style", async () => {
    const copy = makeStyle({ id: "s-copy", name: "Red (copy)", spec: VISUAL.spec });
    const { calls, current } = renderStyles(`/layers/${layer.id}/styles/s-visual`, {
      [`POST ${STYLES}`]: { status: 201, body: { style: copy } },
    });
    await screen.findByRole("heading", { name: "Red" });
    await chooseAction("Duplicate");
    expect(await screen.findByLabelText("Style name")).toHaveValue("Red (copy)");
    await userEvent.click(screen.getByRole("button", { name: "Create" }));
    await waitFor(() => expect(current()).toBe(`/layers/${layer.id}/styles/s-copy`));
    expect(calls.find((call) => call.method === "POST")?.body).toEqual({
      name: "Red (copy)",
      copyFrom: "s-visual",
    });
  });

  it("renames, and shows a taken name in the dialog", async () => {
    let attempt = 0;
    renderStyles(`/layers/${layer.id}/styles/s-visual`, {
      [`PATCH ${STYLES}/s-visual`]: ({ body }) => {
        attempt += 1;
        return attempt === 1
          ? { status: 409, body: { error: "style_name_taken", message: "taken" } }
          : { body: { style: { ...VISUAL, ...(body as object) } } };
      },
    });
    await screen.findByRole("heading", { name: "Red" });
    await chooseAction("Rename");
    const input = await screen.findByLabelText("Style name");
    await userEvent.clear(input);
    await userEvent.type(input, "Default");
    await userEvent.click(screen.getByRole("button", { name: "Rename" }));
    expect(
      await screen.findByText("This layer already has a style with that name."),
    ).toBeInTheDocument();
    await userEvent.clear(input);
    await userEvent.type(input, "Crimson");
    await userEvent.click(screen.getByRole("button", { name: "Rename" }));
    expect(await screen.findByRole("heading", { name: "Crimson" })).toBeInTheDocument();
  });

  it("makes a style the default", async () => {
    const { calls } = renderStyles(`/layers/${layer.id}/styles/s-visual`, {
      [`POST ${STYLES}/s-visual/default`]: {
        body: { layer: { ...layer, defaultStyleId: "s-visual" } },
      },
    });
    await screen.findByRole("heading", { name: "Red" });
    await chooseAction("Make default");
    await waitFor(() =>
      expect(calls.some((call) => call.path === `${STYLES}/s-visual/default`)).toBe(true),
    );
  });

  it("deletes a style that is not the default", async () => {
    const { calls, current } = renderStyles(`/layers/${layer.id}/styles/s-visual`, {
      [`DELETE ${STYLES}/s-visual`]: { status: 204 },
    });
    await screen.findByRole("heading", { name: "Red" });
    await chooseAction("Delete");
    await userEvent.click(await screen.findByRole("button", { name: "Delete style" }));
    await waitFor(() => expect(current()).toBe(`/layers/${layer.id}/styles`));
    expect(calls.some((call) => call.method === "DELETE")).toBe(true);
    const list = await styleList();
    expect(within(list).queryByText("Red")).not.toBeInTheDocument();
  });

  it("warns that maps using a style switch to the default", async () => {
    renderStyles(`/layers/${layer.id}/styles/s-visual`, {
      [`GET ${STYLES}`]: {
        body: { styles: [STARTING, EXPRESSION, { ...VISUAL, usedBy: 2 }] },
      },
    });
    await screen.findByRole("heading", { name: "Red" });
    await chooseAction("Delete");
    expect(
      await screen.findByText("2 maps use this style. They switch to the layer's default style."),
    ).toBeInTheDocument();
  });

  it("opens a style of version 1 as one drawing, and saves several with a filter (D-229)", async () => {
    // As 0.9.0 stored it: the settings at the top, no drawings.
    const {
      id: _id,
      name: _name,
      mark: _mark,
      filter: _filter,
      legend: _legend,
      ...v1
    } = visualModel;
    const old = makeStyle({
      id: "s-visual",
      name: "Red",
      spec: {
        layers: modelToSpec(modelOf(visualModel), "polygon").layers,
        metadata: { [EDITOR_KEY]: { version: 1, ...v1 } },
      },
    });
    const { calls } = renderStyles(`/layers/${layer.id}/styles/s-visual`, {
      [`GET ${STYLES}`]: { body: { styles: [STARTING, EXPRESSION, old] } },
      [`PATCH ${STYLES}/s-visual`]: ({ body }) => ({
        body: { style: { ...old, ...(body as object) } },
      }),
    });
    expect(await screen.findByLabelText("Fill colour")).toHaveValue("#ff0000");
    expect(screen.queryByRole("list", { name: /Drawings/ })).toBeNull();
    expect(screen.queryByText(/JSON-only/)).toBeNull();
    expect(mapProps.preview).toEqual(old.spec.layers);

    await userEvent.click(screen.getByRole("button", { name: "Add a drawing" }));
    await waitFor(() =>
      expect(mapProps.preview?.map((item) => item.id)).toEqual([
        "fill",
        "outline",
        "d2-fill",
        "d2-outline",
      ]),
    );
    await userEvent.click(screen.getByRole("button", { name: "Only some…" }));
    const dialog = await screen.findByRole("dialog");
    await userEvent.click(within(dialog).getByRole("button", { name: "Add filter" }));
    await userEvent.click(await screen.findByRole("menuitem", { name: "name" }));
    await userEvent.type(within(dialog).getByRole("textbox", { name: "Filter name" }), "Lake");
    await userEvent.click(within(dialog).getByRole("button", { name: "Apply" }));
    await waitFor(() => expect(mapProps.preview?.[2]?.filter).toBeDefined());
    expect(mapProps.preview?.[0]).not.toHaveProperty("filter");

    // Hidden while working: gone from the preview, and saved all the same.
    await userEvent.click(screen.getByRole("button", { name: "Hide Drawing 1 on the preview" }));
    await waitFor(() =>
      expect(mapProps.preview?.map((item) => item.id)).toEqual(["d2-fill", "d2-outline"]),
    );
    await userEvent.click(screen.getByRole("button", { name: "Save style" }));
    expect(await screen.findByText(/Saved\./)).toBeInTheDocument();
    const sent = calls.find((call) => call.method === "PATCH")?.body as { spec: StyleSpec };
    expect(sent.spec.layers.map((item) => item.id)).toEqual([
      "fill",
      "outline",
      "d2-fill",
      "d2-outline",
    ]);
    // The first drawing's layers are those of version 1, but for the name the legend may use.
    expect(sent.spec.layers.slice(0, 2).map(({ metadata: _metadata, ...rest }) => rest)).toEqual(
      old.spec.layers,
    );
    expect(sent.spec.layers[2]?.filter).toEqual([
      "all",
      ["==", ["typeof", ["get", "name"]], "string"],
      ["in", "lake", ["downcase", ["get", "name"]]],
    ]);
    expect(sent.spec.layers[3]?.filter).toEqual(sent.spec.layers[2]?.filter);
    expect(sent.spec.metadata?.[EDITOR_KEY]).toMatchObject({
      version: 2,
      drawings: [
        { id: "d2", name: "Drawing 2", filter: { attr: "name", op: "contains", value: "Lake" } },
        { id: "main", name: "Drawing 1", color: "#ff0000", filter: null },
      ],
    });
    expect(JSON.stringify(sent.spec)).not.toMatch(/hidden|hide/i);
    // What was hidden stays hidden on the preview after the save.
    expect(mapProps.preview?.map((item) => item.id)).toEqual(["d2-fill", "d2-outline"]);
    expect(
      screen.getByRole("button", { name: "Show Drawing 1 on the preview" }),
    ).toBeInTheDocument();
  });

  it("reads several drawings back after their JSON was edited (D-229)", async () => {
    const drawings = modelOf(
      {
        ...defaultDrawing("polygon", "d2", "Lakes"),
        color: "#0000ff",
        filter: { attr: "pop", op: "ge", value: 5 },
        minZoom: 4,
        legend: false,
      },
      { ...defaultDrawing("polygon", "main", "Land"), color: "#00ff00" },
    );
    const several = makeStyle({
      id: "s-visual",
      name: "Two",
      spec: modelToSpec(drawings, "polygon", undefined, layer),
    });
    renderStyles(`/layers/${layer.id}/styles/s-visual`, {
      [`GET ${STYLES}`]: { body: { styles: [STARTING, EXPRESSION, several] } },
    });
    expect(await screen.findByRole("button", { name: "Edit Lakes" })).toBeInTheDocument();
    await userEvent.click(screen.getByRole("radio", { name: "JSON" }));
    // Any edit of the JSON: its model no longer speaks for the layers, which are read again.
    const textarea = screen.getByLabelText<HTMLTextAreaElement>("Style JSON");
    const edited = textarea.value.replace("#0000ff", "#ff00ff");
    expect(edited).not.toBe(textarea.value);
    await userEvent.clear(textarea);
    await userEvent.paste(edited);
    await userEvent.click(screen.getByRole("radio", { name: "Visual" }));
    expect(screen.queryByText("This style is JSON-only")).toBeNull();
    const list = screen.getByRole("list", { name: "Drawings, the top one first" });
    expect(
      within(list)
        .getAllByRole("listitem")
        .map((item) => item.getAttribute("aria-label")),
    ).toEqual(["Lakes", "Land"]);
    expect(screen.getByLabelText("Fill colour")).toHaveValue("#ff00ff");
    expect(screen.getByLabelText("From zoom")).toHaveValue("4");
    expect(screen.getByText(/^Only where pop /)).toBeInTheDocument();
    expect(screen.getByRole("switch", { name: "This drawing in the legend" })).not.toBeChecked();
  });

  it("previews unsaved visual edits and saves the layers with the model", async () => {
    const { calls } = renderStyles(`/layers/${layer.id}/styles/s-visual`, {
      [`PATCH ${STYLES}/s-visual`]: ({ body }) => ({
        body: { style: { ...VISUAL, ...(body as object) } },
      }),
    });
    const field = await screen.findByLabelText("Fill colour");
    expect(field).toHaveValue("#ff0000");
    await userEvent.clear(field);
    await userEvent.type(field, "#00ff00");
    await waitFor(() =>
      expect(mapProps.preview?.[0]?.paint).toMatchObject({ "fill-color": "#00ff00" }),
    );
    expect(screen.getByText(/Unsaved changes/)).toBeInTheDocument();
    // A copy or a new style would leave the edits behind.
    expect(screen.getByRole("button", { name: "New style" })).toBeDisabled();
    await openMenu();
    expect(screen.getByRole("menuitem", { name: /^Duplicate/ })).toHaveTextContent(
      "Save or discard the changes to this style first.",
    );
    await userEvent.keyboard("{Escape}");
    await userEvent.click(screen.getByRole("button", { name: "Save style" }));
    expect(await screen.findByText(/Saved\./)).toBeInTheDocument();
    const spec = calls.find((call) => call.method === "PATCH")?.body as { spec: StyleSpec };
    expect(spec.spec.layers[0]?.paint).toMatchObject({ "fill-color": "#00ff00" });
    expect(spec.spec.metadata?.[EDITOR_KEY]).toMatchObject({
      version: 2,
      drawings: [{ id: "main", color: "#00ff00" }],
    });
  });

  it("doesn't save while a typed edge is wrong, and saves what is typed once it is right", async () => {
    const own = {
      ...defaultDrawing("polygon"),
      kind: "graduated" as const,
      graduated: {
        attribute: "pop",
        method: "own" as const,
        classes: 3,
        ramp: "blues" as const,
        breaks: [10, 5000],
        colors: ["#eff6ff", "#60a5fa", "#1e3a8a"],
        noDataColor: "#d1d5db",
      },
    };
    const style = { ...VISUAL, spec: modelToSpec(modelOf(own), "polygon") };
    const { calls } = renderStyles(`/layers/${layer.id}/styles/s-visual`, {
      [`GET ${STYLES}`]: { body: { styles: [STARTING, style] } },
      [`PATCH ${STYLES}/s-visual`]: ({ body }) => ({
        body: { style: { ...style, ...(body as object) } },
      }),
    });
    const patches = () => calls.filter((call) => call.method === "PATCH");
    const edge = await screen.findByRole("textbox", { name: "Edge 1" });
    const save = screen.getByRole("button", { name: "Save style" });
    expect(save).toBeDisabled();
    await userEvent.clear(edge);
    await userEvent.type(edge, "1,234");
    expect(screen.getByText(/Unsaved changes/)).toBeVisible();
    await userEvent.click(save);
    expect(patches()).toHaveLength(0);
    expect(edge).toHaveFocus();
    expect(screen.getByText(/the comma could mean both/)).toBeVisible();
    expect((await screen.findAllByText("The style is not saved")).length).toBeGreaterThan(0);
    // Discard takes away what was typed.
    await userEvent.click(screen.getByRole("button", { name: "Discard" }));
    expect(edge).toHaveValue("10");
    expect(save).toBeDisabled();
    // Nor is it said any more that something is not saved.
    await waitFor(() => expect(screen.queryAllByText("The style is not saved")).toHaveLength(0));
    // Straight from the field to the button.
    await userEvent.clear(edge);
    await userEvent.type(edge, "1234");
    await userEvent.click(save);
    await waitFor(() => expect(patches()).toHaveLength(1));
    const { spec } = (patches()[0] as { body: unknown }).body as { spec: StyleSpec };
    expect(spec.metadata?.[EDITOR_KEY]).toMatchObject({
      drawings: [{ graduated: { breaks: [1234, 5000] } }],
    });
  });

  it("asks before JSON that the form can't read makes a visual style JSON-only, and says why", async () => {
    const { calls } = renderStyles(`/layers/${layer.id}/styles/s-visual`, {
      [`PATCH ${STYLES}/s-visual`]: ({ body }) => ({
        body: { style: { ...VISUAL, ...(body as object) } },
      }),
    });
    await screen.findByLabelText("Fill colour");
    await userEvent.click(screen.getByRole("radio", { name: "JSON" }));
    const textarea = screen.getByLabelText("Style JSON") as HTMLTextAreaElement;
    const shown = JSON.parse(textarea.value) as StyleSpec;
    expect(shown.metadata?.[EDITOR_KEY]).toMatchObject({ drawings: [{ color: "#ff0000" }] });
    expect(
      screen.getByText(
        "The visual editor keeps what it can read. If it can't read your change, the style becomes JSON-only when you save.",
      ),
    ).toBeInTheDocument();
    // Not edited yet: nothing to save.
    expect(screen.getByRole("button", { name: "Save style" })).toBeDisabled();

    const edited = { layers: [{ ...shown.layers[0], paint: { "fill-translate": [1, 1] } }] };
    await userEvent.clear(textarea);
    await userEvent.click(textarea);
    await userEvent.paste(JSON.stringify(edited));
    expect(screen.getByText(/saving from JSON makes this style JSON-only/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Save style" }));
    // The stored style is visual: a dialog says what saving JSON does.
    const dialog = await screen.findByRole("alertdialog", { name: "Save as a JSON-only style?" });
    expect(dialog).toHaveTextContent("The visual editor has no setting for “fill-translate”.");
    await userEvent.click(within(dialog).getByRole("button", { name: "Save from JSON" }));
    await waitFor(() => expect(calls.some((call) => call.method === "PATCH")).toBe(true));
    const body = calls.find((call) => call.method === "PATCH")?.body as { spec: StyleSpec };
    expect(body.spec).toEqual(edited);
    expect(body.spec.metadata).toBeUndefined();
  });

  it("saves edited JSON that the form can read as a visual style, without a question", async () => {
    const { calls } = renderStyles(`/layers/${layer.id}/styles/s-visual`, {
      [`PATCH ${STYLES}/s-visual`]: ({ body }) => ({
        body: { style: { ...VISUAL, ...(body as object) } },
      }),
    });
    await screen.findByLabelText("Fill colour");
    await userEvent.click(screen.getByRole("radio", { name: "JSON" }));
    const textarea = screen.getByLabelText<HTMLTextAreaElement>("Style JSON");
    const edited = textarea.value.replaceAll("#ff0000", "#123456");
    await userEvent.clear(textarea);
    await userEvent.click(textarea);
    await userEvent.paste(edited);
    expect(screen.getByText("Unsaved changes.")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Save style" }));
    expect(await screen.findByText(/Saved\./)).toBeInTheDocument();
    expect(screen.queryByRole("alertdialog")).toBeNull();
    const body = calls.find((call) => call.method === "PATCH")?.body as { spec: StyleSpec };
    expect(body.spec.layers[0]?.paint).toMatchObject({ "fill-color": "#123456" });
    expect(body.spec.metadata?.[EDITOR_KEY]).toMatchObject({
      version: 2,
      drawings: [{ id: "main", color: "#123456" }],
    });
    // Still on the JSON tab, and the form opens with it.
    expect(screen.getByRole("radio", { name: "JSON" })).toBeChecked();
    await userEvent.click(screen.getByRole("radio", { name: "Visual" }));
    expect(screen.getByLabelText("Fill colour")).toHaveValue("#123456");
  });

  it("says that an edit of the form's own settings in the JSON is not read", async () => {
    renderStyles(`/layers/${layer.id}/styles/s-visual`);
    await screen.findByLabelText("Fill colour");
    await userEvent.click(screen.getByRole("radio", { name: "JSON" }));
    const textarea = screen.getByLabelText<HTMLTextAreaElement>("Style JSON");
    const spec = JSON.parse(textarea.value) as StyleSpec;
    const write = async (next: StyleSpec) => {
      await userEvent.clear(textarea);
      await userEvent.click(textarea);
      await userEvent.paste(JSON.stringify(next));
    };
    const said = () =>
      screen.queryByText(/are written from the layers\. Change the layers instead/);
    // The layers alone: what is usual.
    await write({ ...spec, layers: spec.layers.map((item) => ({ ...item, minzoom: 3 })) });
    expect(said()).toBeNull();
    const text = JSON.stringify(spec.metadata).replaceAll("#ff0000", "#00ff00");
    await write({ ...spec, metadata: JSON.parse(text) });
    expect(said()).toBeInTheDocument();
    // The same change in the layers: both say one thing.
    await write(JSON.parse(JSON.stringify(spec).replaceAll("#ff0000", "#00ff00")));
    expect(said()).toBeNull();
  });

  it("shows JSON parse errors inline and keeps Save off", async () => {
    renderStyles(`/layers/${layer.id}/styles/s-visual`);
    await screen.findByLabelText("Fill colour");
    await userEvent.click(screen.getByRole("radio", { name: "JSON" }));
    const textarea = screen.getByLabelText("Style JSON");
    await userEvent.clear(textarea);
    await userEvent.type(textarea, "{{ not json");
    expect(screen.getByRole("alert")).toHaveTextContent(/Not valid JSON/);
    expect(textarea).toHaveAttribute("aria-invalid", "true");
    expect(screen.getByRole("button", { name: "Save style" })).toBeDisabled();
    // Back to Visual is refused until the JSON parses.
    await userEvent.click(screen.getByRole("radio", { name: "Visual" }));
    expect(
      screen.getByText("Fix the JSON before switching to the visual editor."),
    ).toBeInTheDocument();
    // Fixed: the message has nothing to say any more.
    await userEvent.clear(textarea);
    await userEvent.click(textarea);
    await userEvent.paste('{"layers": [{"id": "a", "type": "fill"}]}');
    expect(screen.queryByText(/^Fix the JSON before/)).toBeNull();
  });

  it("shows a JSON-only style's notice and can start a visual style", async () => {
    renderStyles(`/layers/${layer.id}/styles/s-expr`);
    // A JSON-only style opens in the JSON mode.
    expect(await screen.findByLabelText("Style JSON")).toBeInTheDocument();
    expect(screen.getByRole("radio", { name: "JSON" })).toBeChecked();
    await userEvent.click(screen.getByRole("radio", { name: "Visual" }));
    expect(screen.getByText("This style is JSON-only")).toBeInTheDocument();
    expect(screen.getByRole("region", { name: "Style JSON" })).toHaveTextContent('"colour"');
    await userEvent.click(screen.getByRole("button", { name: "Start a visual style" }));
    await userEvent.click(await screen.findByRole("button", { name: "Replace the layers" }));
    expect(await screen.findByLabelText("Fill colour")).toHaveValue("#2563eb");
    expect(screen.getByRole("button", { name: "Save style" })).toBeEnabled();
  });

  it("keeps the edits when the style changed meanwhile, and loads the saved one on request", async () => {
    const T2 = "2026-12-02T10:00:00Z";
    let now = VISUAL;
    const { calls } = renderStyles(`/layers/${layer.id}/styles/s-visual`, {
      [`GET ${STYLES}`]: () => ({ body: { styles: [STARTING, now] } }),
      [`PATCH ${STYLES}/s-visual`]: ({ body }) => {
        const { updatedAt, ...change } = body as Partial<Style>;
        if (updatedAt !== now.updatedAt) {
          return { status: 409, body: { error: "style_changed", message: "Changed." } };
        }
        now = { ...now, ...change, updatedAt: "2026-12-03T10:00:00Z" };
        return { body: { style: now } };
      },
    });
    const colour = await screen.findByLabelText("Fill colour");
    await userEvent.clear(colour);
    await userEvent.type(colour, "#00ff00");
    now = {
      ...VISUAL,
      spec: modelToSpec(modelOf({ ...visualModel, color: "#0000ff" }), "polygon"),
      updatedAt: T2,
    };
    await userEvent.click(screen.getByRole("button", { name: "Save style" }));
    expect(await screen.findByText("This style changed since you opened it")).toBeInTheDocument();
    expect(colour).toHaveValue("#00ff00");
    expect(screen.getByRole("button", { name: "Save style" })).toBeDisabled();

    await userEvent.click(screen.getByRole("button", { name: "Load the saved style" }));
    await waitFor(() => expect(screen.getByLabelText("Fill colour")).toHaveValue("#0000ff"));
    expect(screen.queryByText("This style changed since you opened it")).toBeNull();
    await userEvent.clear(screen.getByLabelText("Fill colour"));
    await userEvent.type(screen.getByLabelText("Fill colour"), "#00ff00");
    await userEvent.click(screen.getByRole("button", { name: "Save style" }));
    expect(await screen.findByText(/Saved\./)).toBeInTheDocument();
    expect(calls.filter((call) => call.method === "PATCH").at(-1)?.body).toMatchObject({
      updatedAt: T2,
    });
  });

  it("saves edits after the style was given another name", async () => {
    const renamed = { ...VISUAL, name: "Scarlet", updatedAt: "2026-12-02T10:00:00Z" };
    const { calls } = renderStyles(`/layers/${layer.id}/styles/s-visual`, {
      [`PATCH ${STYLES}/s-visual`]: { body: { style: renamed } },
    });
    const colour = await screen.findByLabelText("Fill colour");
    await userEvent.clear(colour);
    await userEvent.type(colour, "#00ff00");
    await chooseAction("Rename");
    await userEvent.type(await screen.findByLabelText("Style name"), "x{Enter}");
    await screen.findByRole("heading", { name: "Scarlet" });
    expect(colour).toHaveValue("#00ff00");
    await userEvent.click(screen.getByRole("button", { name: "Save style" }));
    await waitFor(() =>
      expect(calls.filter((call) => call.method === "PATCH")[1]?.body).toMatchObject({
        updatedAt: renamed.updatedAt,
      }),
    );
  });

  it("shows the server's invalid_style message when saving fails", async () => {
    renderStyles(`/layers/${layer.id}/styles/s-expr`, {
      [`PATCH ${STYLES}/s-expr`]: {
        status: 422,
        body: {
          error: "invalid_style",
          message: 'layers[0].paint.fill-color: color expected, "nope" found',
        },
      },
    });
    const textarea = (await screen.findByLabelText("Style JSON")) as HTMLTextAreaElement;
    const spec = JSON.parse(textarea.value) as StyleSpec;
    const next = { layers: [{ ...spec.layers[0], paint: { "fill-color": "nope" } }] };
    await userEvent.clear(textarea);
    await userEvent.click(textarea);
    await userEvent.paste(JSON.stringify(next));
    await userEvent.click(screen.getByRole("button", { name: "Save style" }));
    const alert = await screen.findByText(/color expected/);
    expect(alert.closest("[role=alert]")).toHaveTextContent("The style is not valid");
    // Discard brings the stored JSON back.
    await userEvent.click(screen.getByRole("button", { name: "Discard" }));
    expect((screen.getByLabelText("Style JSON") as HTMLTextAreaElement).value).toContain("colour");
  });

  it("colours by category with values from the stats endpoint", async () => {
    renderStyles(`/layers/${layer.id}/styles/s-visual`, {
      [`GET ${LAYER}/attributes/name/stats`]: {
        body: {
          attribute: { name: "name", type: "text" },
          count: 10,
          nulls: 1,
          values: [
            { value: "north", count: 6 },
            { value: null, count: 1 },
            { value: "south", count: 3 },
          ],
        },
      },
    });
    await screen.findByLabelText("Fill colour");
    await userEvent.click(screen.getByRole("radio", { name: /Categories/ }));
    await chooseOption(screen.getByRole("combobox", { name: "Field" }), "name (text)");
    const categories = await screen.findByRole("list", { name: "Categories" });
    expect(within(categories).getByLabelText("“north”")).toBeInTheDocument();
    expect(within(categories).getByLabelText("“south”")).toBeInTheDocument();
    await waitFor(() =>
      expect(paintOf(mapProps.preview?.[0])["fill-color"]).toEqual(
        expect.arrayContaining(["match", "north", "south"]),
      ),
    );
  });

  it("classifies a numeric attribute with breaks from the stats endpoint", async () => {
    const { calls } = renderStyles(`/layers/${layer.id}/styles/s-visual`, {
      [`GET ${LAYER}/attributes/pop/stats`]: {
        body: {
          attribute: { name: "pop", type: "bigint" },
          count: 10,
          nulls: 0,
          values: [],
          numeric: { min: 0, max: 100, breaks: { equalInterval: [50], quantile: [20] } },
        },
      },
    });
    await screen.findByLabelText("Fill colour");
    await userEvent.click(screen.getByRole("radio", { name: /Classes/ }));
    await chooseOption(screen.getByRole("combobox", { name: "Classes" }), "2");
    await chooseOption(screen.getByRole("combobox", { name: "Field" }), "pop (bigint)");
    const classes = await screen.findByRole("list", { name: "Classes" });
    expect(within(classes).getByText("below 20")).toBeInTheDocument();
    expect(within(classes).getByText("20 and above")).toBeInTheDocument();
    expect(calls.some((call) => call.url.includes("/attributes/pop/stats?classes=2"))).toBe(true);
  });

  it("offers the fonts of the assembled style for labels", async () => {
    renderStyles(`/layers/${layer.id}/styles/s-visual`);
    await screen.findByLabelText("Fill colour");
    await userEvent.click(screen.getByRole("checkbox", { name: "Show labels" }));
    await userEvent.click(screen.getByRole("combobox", { name: "Font" }));
    const fonts = await screen.findByRole("listbox");
    expect(
      within(fonts)
        .getAllByRole("option")
        .map((option) => option.textContent),
    ).toEqual(["Noto Sans Regular", "Open Sans Bold"]);
    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(mapProps.preview?.at(-1)?.type).toBe("symbol"));
  });

  it("asks before leaving with unsaved changes", async () => {
    const { current } = renderStyles(`/layers/${layer.id}/styles/s-visual`);
    const field = await screen.findByLabelText("Fill colour");
    await userEvent.clear(field);
    await userEvent.type(field, "#00ff00");
    await userEvent.click(screen.getByRole("link", { name: "By colour attribute" }));
    expect(
      await screen.findByRole("alertdialog", { name: "Leave without saving?" }),
    ).toBeInTheDocument();
    expect(current()).toBe(`/layers/${layer.id}/styles/s-visual`);
    await userEvent.click(screen.getByRole("button", { name: "Leave" }));
    await waitFor(() => expect(current()).toBe(`/layers/${layer.id}/styles/s-expr`));
  });

  describe("Legend", () => {
    const KEY = "karta:legend";
    const classified = {
      ...visualModel,
      kind: "categorized" as const,
      categorized: {
        attribute: "pop",
        categories: [
          { value: 1, color: "#ff0000" },
          { value: 2, color: "#00ff00" },
        ],
        otherColor: "#999999",
      },
    };
    const CLASSIFIED = {
      ...VISUAL,
      spec: modelToSpec(modelOf(classified), "polygon", {
        mine: 1,
        [KEY]: { title: "Old", labels: { "value:1": "First", "value:9": "Gone" } },
      }),
    };
    const open = async () => {
      const stub = renderStyles(`/layers/${layer.id}/styles/s-visual`, {
        [`GET ${STYLES}`]: { body: { styles: [STARTING, EXPRESSION, CLASSIFIED] } },
        [`PATCH ${STYLES}/s-visual`]: ({ body }) => ({
          body: { style: { ...CLASSIFIED, ...(body as object) } },
        }),
      });
      await screen.findByRole("switch", { name: "Show in the legend" });
      return stub;
    };
    const section = () => within(screen.getByRole("region", { name: "Legend" }));
    const preview = () => within(screen.getByRole("region", { name: "Legend preview" }));
    const json = () => screen.getByLabelText("Style JSON") as HTMLTextAreaElement;
    const setJson = async (spec: StyleSpec | string) => {
      await userEvent.clear(json());
      await userEvent.click(json());
      await userEvent.paste(typeof spec === "string" ? spec : JSON.stringify(spec));
    };
    const save = async (calls: { method: string; body?: unknown }[]) => {
      await userEvent.click(screen.getByRole("button", { name: "Save style" }));
      await waitFor(() => expect(calls.some((call) => call.method === "PATCH")).toBe(true));
      const sent = calls.find((call) => call.method === "PATCH");
      return (sent?.body as { spec: StyleSpec } | undefined)?.spec;
    };

    it("labels rows with spaces typed as they come, and saves them trimmed with the model", async () => {
      const { calls } = await open();
      expect(section().getByLabelText("Title")).toHaveValue("Old");
      expect(section().getByLabelText("Label for 1")).toHaveValue("First");
      const second = section().getByLabelText("Label for 2");
      expect(second).toHaveAttribute("placeholder", "2");
      await userEvent.type(second, " Main road ");
      expect(second).toHaveValue(" Main road ");
      await userEvent.tab();
      expect(second).toHaveValue("Main road");
      expect(preview().getByText("Main road")).toBeInTheDocument();
      await userEvent.clear(section().getByLabelText("Title"));
      const spec = await save(calls);
      expect(spec?.metadata).toEqual({
        mine: 1,
        [EDITOR_KEY]: modelOf(classified),
        [KEY]: { labels: { "value:1": "First", "value:2": "Main road" } },
      });
      expect(spec?.layers).toEqual(CLASSIFIED.spec.layers);
    });

    it("discards an unsaved legend", async () => {
      await open();
      await userEvent.click(section().getByRole("switch"));
      expect(screen.queryByRole("region", { name: "Legend preview" })).not.toBeInTheDocument();
      expect(screen.getByText("Unsaved changes.")).toBeInTheDocument();
      await userEvent.click(screen.getByRole("button", { name: "Discard" }));
      expect(section().getByLabelText("Title")).toHaveValue("Old");
      expect(screen.queryByText("Unsaved changes.")).not.toBeInTheDocument();
    });

    it("stays the same across modes, and hand edits of it keep the style visual", async () => {
      const { calls } = await open();
      await userEvent.clear(section().getByLabelText("Title"));
      await userEvent.type(section().getByLabelText("Title"), "Roads");
      await userEvent.click(screen.getByRole("radio", { name: "JSON" }));
      expect(JSON.parse(json().value).metadata[KEY].title).toBe("Roads");
      // The section writes into the text.
      await userEvent.type(section().getByLabelText("Title"), " A");
      expect(JSON.parse(json().value).metadata[KEY].title).toBe("Roads A");
      // The text shows in the section, and is still the visual style.
      const shown = JSON.parse(json().value) as StyleSpec;
      await setJson({ ...shown, metadata: { ...shown.metadata, [KEY]: { title: "By hand" } } });
      expect(section().getByLabelText("Title")).toHaveValue("By hand");
      expect(screen.getByText("Unsaved changes.")).toBeInTheDocument();
      await userEvent.click(screen.getByRole("radio", { name: "Visual" }));
      expect(section().getByLabelText("Title")).toHaveValue("By hand");
      const spec = await save(calls);
      expect(spec?.metadata).toEqual({
        mine: 1,
        [EDITOR_KEY]: modelOf(classified),
        [KEY]: { title: "By hand" },
      });
    });

    it("is off while the JSON does not parse, and shows the last legend", async () => {
      await open();
      await userEvent.click(screen.getByRole("radio", { name: "JSON" }));
      await setJson("{{");
      expect(section().getByLabelText("Title")).toBeDisabled();
      expect(section().getByLabelText("Title")).toHaveValue("Old");
      expect(section().getByText("Fix the JSON to change the legend.")).toBeInTheDocument();
      expect(preview().getByText("First")).toBeInTheDocument();
    });

    it("is read-only for non-admins", async () => {
      user.canAdminister = false;
      await open();
      expect(section().getByLabelText("Title")).toBeDisabled();
      expect(section().getByRole("switch")).toHaveAttribute("aria-disabled", "true");
    });
  });
});
