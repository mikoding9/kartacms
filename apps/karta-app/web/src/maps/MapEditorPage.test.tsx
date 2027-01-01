import { HIDE_ALL, mapFilterExpression } from "@karta/job-types/map-filter";
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Basemap, KartaMap, MapLayer, MapSaveBody, Style } from "../api/types.ts";
import {
  findToast,
  makeLayer,
  renderAt,
  type StubRequest,
  type StubRoutes,
  stubFetch,
} from "../test/utils.tsx";
import { chooseOption } from "../ui/testing.ts";
import type { OverlayLayerInput } from "./overlay.ts";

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

const canvas = vi.hoisted(() => ({
  props: null as null | {
    styleUrl: string;
    layers: OverlayLayerInput[];
    onBasemapLayers?: (layers: object[] | null) => void;
  },
  fitExtent: (() => {}) as (extent: number[]) => void,
  capture: undefined as undefined | (() => Promise<Blob>),
  settled: undefined as undefined | ((signal: AbortSignal) => Promise<Blob>),
}));
// jsdom decodes no pictures: the author's own goes as it is.
vi.mock("../map/thumbnail.ts", async (original) => ({
  ...(await original<typeof import("../map/thumbnail.ts")>()),
  thumbnailFromFile: async (file: Blob) => file,
}));
vi.mock("./MapCanvas.tsx", () => ({
  MapCanvas: (props: {
    styleUrl: string;
    layers: OverlayLayerInput[];
    controllerRef?: { current: unknown };
  }) => {
    canvas.props = props;
    if (props.controllerRef) {
      props.controllerRef.current = {
        getView: () => ({ center: [13.4, 52.52], zoom: 11.5, bearing: 0, pitch: 0 }),
        fitExtent: canvas.fitExtent,
        ...(canvas.capture ? { captureThumbnail: canvas.capture } : {}),
        ...(canvas.settled ? { captureSettled: canvas.settled } : {}),
      };
    }
    return <div data-testid="canvas">{props.styleUrl}</div>;
  },
}));

const { MapEditorPage } = await import("./MapEditorPage.tsx");
const { forgetLastMap, useLastMap } = await import("./lastMap.ts");

const parks = makeLayer({ id: "l-parks", slug: "parks", title: "Parks", extent: [0, 0, 10, 10] });
const roads = makeLayer({ id: "l-roads", slug: "roads", title: "Roads", extent: [5, 5, 20, 20] });
const lakes = makeLayer({ id: "l-lakes", slug: "lakes", title: "Lakes" });
const dem = makeLayer({
  id: "l-dem",
  slug: "dem",
  title: "Elevation",
  kind: "raster",
  sourceType: "remote",
  geometryType: null,
  remote: { protocol: "xyz", proxy: false },
});

function style(id: string, layerId: string, name: string, isDefault = false): Style {
  return {
    id,
    layerId,
    name,
    spec: { layers: [{ id: "a", type: "fill" }] },
    isDefault,
    usedBy: 0,
    createdAt: "",
    updatedAt: "",
  };
}

const STYLES: Record<string, Style[]> = {
  "l-parks": [style("s-parks", "l-parks", "Green", true)],
  "l-roads": [style("s-roads", "l-roads", "Grey", true), style("s-roads-2", "l-roads", "Bold")],
  "l-lakes": [style("s-lakes", "l-lakes", "Blue", true)],
  "l-dem": [
    {
      ...style("s-dem", "l-dem", "Raster", true),
      spec: { layers: [{ id: "raster", type: "raster", paint: { "raster-opacity": 1 } }] },
    },
  ],
};

const BASEMAPS: Basemap[] = [
  {
    id: "bm-liberty",
    name: "Liberty",
    type: "vector_style",
    url: "https://tiles.openfreemap.org/styles/liberty",
    attribution: null,
    isDefault: true,
    usedBy: 0,
    thumbnailUrl: null,
    createdAt: "",
    updatedAt: "",
  },
  {
    id: "bm-dark",
    name: "Dark",
    type: "vector_style",
    url: "https://tiles.openfreemap.org/styles/dark",
    attribution: null,
    isDefault: false,
    usedBy: 0,
    thumbnailUrl: null,
    createdAt: "",
    updatedAt: "",
  },
];

const mapLayer = (layer: typeof parks) => ({
  layerId: layer.id,
  styleId: null,
  visible: true,
  opacity: 1,
  closed: false,
  groupId: null as string | null,
  filter: null as MapLayer["filter"],
  filterProblem: null as string | null,
  interaction: null,
  style: null,
  below: null,
  layer: {
    id: layer.id,
    slug: layer.slug,
    title: layer.title,
    geometryType: layer.geometryType,
    kind: layer.kind,
    visibility: layer.visibility,
  },
  styleName: null,
});

function makeMap(overrides: Partial<KartaMap> = {}): KartaMap {
  return {
    id: "m1",
    slug: "city",
    title: "City",
    description: null,
    basemapId: null,
    noBasemap: false,
    visibility: "private",
    activeKeyCount: 0,
    listed: false,
    takenDown: false,
    thumbnailUrl: null,
    panelThumbnailUrl: null,
    thumbnailChosen: false,
    canMakePublic: true,
    canEditWithoutClosed: false,
    canEdit: true,
    teams: [],
    keywords: [],
    view: null,
    revision: 3,
    owner: null,
    // Bottom first: parks is drawn below roads.
    layers: [mapLayer(parks), mapLayer(roads)],
    groups: [],
    design: null,
    createdAt: "2026-12-01T10:00:00Z",
    updatedAt: "2026-12-20T10:00:00Z",
    ...overrides,
  };
}

beforeEach(() => {
  user.canAdminister = true;
  canvas.props = null;
  canvas.capture = undefined;
  canvas.settled = undefined;
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/** The requests for styles: one for all of a map's layers (D-226). */
const styleCalls = (calls: StubRequest[]) =>
  calls.filter((call) => call.path === "/api/layers" && call.url.includes("include=styles"));

function renderEditor(
  routes: StubRoutes = {},
  map = makeMap(),
  styles = STYLES,
  path = "/maps/m1",
) {
  const all: StubRoutes = {
    "GET /api/maps/m1": { body: { map } },
    "GET /api/layers": { body: { layers: [parks, roads, lakes, dem] } },
    "GET /api/basemaps": { body: { basemaps: BASEMAPS } },
    ...routes,
  };
  const listed = all["GET /api/layers"];
  const stub = stubFetch({
    ...all,
    // With `include=styles`: the layers asked for that the person reads, each with its styles.
    "GET /api/layers": (request) => {
      const reply = typeof listed === "function" ? listed(request) : listed;
      const query = new URL(request.url, "http://localhost").searchParams;
      if (!reply || reply === "network" || query.get("include") !== "styles") {
        return reply ?? { status: 599 };
      }
      const ids = new Set(query.get("id")?.split(","));
      const layers = (reply.body as { layers: { id: string }[] }).layers
        .filter((layer) => ids.has(layer.id))
        .map((layer) => ({ ...layer, styles: styles[layer.id] ?? [] }));
      return { ...reply, body: { layers, total: layers.length } };
    },
  });
  const rendered = renderAt(path, <MapEditorPage id="m1" />);
  return { ...stub, ...rendered };
}

const rows = () =>
  // Its own rows only: a layer's legend is a list too.
  [...screen.getByRole("list", { name: "Map layers, top first" }).children].map((item) =>
    item.getAttribute("aria-label"),
  );

const overlaySlugs = () => canvas.props?.layers.map((layer) => layer.slug);

async function ready() {
  await screen.findByRole("list", { name: "Map layers, top first" });
  await waitFor(() =>
    expect(canvas.props?.layers.every((layer) => layer.styles !== null)).toBe(true),
  );
}

/** The drawer opens unless it is open already. */
async function openDrawer(name: "Layers" | "Basemap" | "Layout" | "View" | "About" | "History") {
  const button = await screen.findByRole("button", { name });
  if (button.getAttribute("aria-expanded") !== "true") await userEvent.click(button);
}

/** The page's own title is there beside the editor's: its parts load when first needed. */
const pageShown = () =>
  waitFor(() => expect(screen.getAllByRole("heading", { level: 1, name: "City" })).toHaveLength(2));

/** Shows a layer's settings. */
async function openLayer(name: string) {
  const button = await screen.findByRole("button", { name });
  if (button.getAttribute("aria-expanded") !== "true") await userEvent.click(button);
}

const menuOf = (name: string) => screen.getByRole("button", { name: `Actions for ${name}` });

/** From the menu of a layer ("Roads") or a group ("group Base"). */
async function fromMenu(name: string, item: string | RegExp) {
  await userEvent.click(menuOf(name));
  await userEvent.click(await screen.findByRole("menuitem", { name: item }));
}

/** What such a menu offers but can't do now. */
async function disabledIn(name: string) {
  await userEvent.click(menuOf(name));
  const items = await screen.findAllByRole("menuitem");
  const off = items.filter((item) => item.getAttribute("aria-disabled") === "true");
  await userEvent.keyboard("{Escape}");
  return off.map((item) => item.textContent);
}

const saveButton = () => screen.getByRole("button", { name: "Save" });

beforeEach(() => {
  sessionStorage.clear();
  forgetLastMap();
});

describe("MapEditorPage", () => {
  it("shows the layers top first and draws them bottom first", async () => {
    renderEditor();
    await ready();
    expect(rows()).toEqual(["Roads", "Parks"]);
    expect(overlaySlugs()).toEqual(["parks", "roads"]);
    expect(canvas.props?.styleUrl).toBe("/pub/maps/city/style.json?plain=true");
    expect(saveButton()).toBeDisabled();
  });

  it("adds layers from the picker on top", async () => {
    renderEditor();
    await ready();
    await userEvent.click(screen.getByRole("button", { name: "Add layers" }));
    const dialog = await screen.findByRole("dialog", { name: "Add layers" });
    // Base UI's checkbox is a span: disabled shows as aria-disabled.
    expect(within(dialog).getByRole("checkbox", { name: /Parks/ })).toHaveAttribute(
      "aria-disabled",
      "true",
    );
    expect(within(dialog).getByRole("checkbox", { name: /Elevation/ })).not.toHaveAttribute(
      "aria-disabled",
    );
    await userEvent.type(within(dialog).getByLabelText("Search layers"), "lak");
    expect(within(dialog).queryByRole("checkbox", { name: /Roads/ })).not.toBeInTheDocument();
    await userEvent.click(within(dialog).getByRole("checkbox", { name: /Lakes/ }));
    await userEvent.click(within(dialog).getByRole("button", { name: "Add 1 layer" }));
    expect(rows()).toEqual(["Lakes", "Roads", "Parks"]);
    await waitFor(() => expect(overlaySlugs()).toEqual(["parks", "roads", "lakes"]));
    expect(saveButton()).toBeEnabled();
  });

  it("adds a remote raster layer, with its style and opacity", async () => {
    renderEditor();
    await ready();
    await userEvent.click(screen.getByRole("button", { name: "Add layers" }));
    const dialog = await screen.findByRole("dialog", { name: "Add layers" });
    await userEvent.click(within(dialog).getByRole("checkbox", { name: /Elevation/ }));
    await userEvent.click(within(dialog).getByRole("button", { name: "Add 1 layer" }));
    expect(rows()).toEqual(["Elevation", "Roads", "Parks"]);
    await waitFor(() => expect(overlaySlugs()).toEqual(["parks", "roads", "dem"]));
    await openLayer("Elevation");
    expect(await screen.findByRole("combobox", { name: "Style of Elevation" })).toBeEnabled();
    fireEvent.change(screen.getByRole("slider", { name: "Opacity of Elevation" }), {
      target: { value: "40" },
    });
    await waitFor(() =>
      expect(canvas.props?.layers.find((layer) => layer.slug === "dem")?.opacity).toBe(0.4),
    );
  });

  it("reorders with the buttons and Alt+Arrow keys, keeping the focus", async () => {
    renderEditor();
    await ready();
    await fromMenu("Parks", "Move up");
    expect(rows()).toEqual(["Parks", "Roads"]);
    expect(overlaySlugs()).toEqual(["roads", "parks"]);
    expect(screen.getByText("Parks moved to position 1 of 2.")).toBeInTheDocument();

    const handle = screen.getByRole("button", { name: "Reorder Parks" });
    handle.focus();
    await userEvent.keyboard("{Alt>}{ArrowDown}{/Alt}");
    expect(rows()).toEqual(["Roads", "Parks"]);
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Reorder Parks" })).toHaveFocus(),
    );
    expect(await disabledIn("Roads")).toContain("Move up");
    expect(await disabledIn("Parks")).toContain("Move down");
  });

  it("reorders by drag and drop", async () => {
    renderEditor();
    await ready();
    const [roadsRow, parksRow] = within(
      screen.getByRole("list", { name: "Map layers, top first" }),
    ).getAllByRole("listitem") as [HTMLElement, HTMLElement];
    fireEvent.pointerDown(screen.getByRole("button", { name: "Reorder Parks" }));
    const dataTransfer = { setData: vi.fn(), effectAllowed: "", dropEffect: "" };
    fireEvent.dragStart(parksRow, { dataTransfer });
    fireEvent.dragOver(roadsRow, { dataTransfer });
    fireEvent.drop(roadsRow, { dataTransfer });
    expect(rows()).toEqual(["Parks", "Roads"]);
  });

  it("toggles visibility, sets opacity and picks a style", async () => {
    renderEditor();
    await ready();
    const toggle = screen.getByRole("button", { name: "Show Roads" });
    expect(toggle).toHaveAttribute("aria-pressed", "true");
    await userEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-pressed", "false");

    await openLayer("Parks");
    fireEvent.change(screen.getByRole("slider", { name: "Opacity of Parks" }), {
      target: { value: "40" },
    });
    expect(screen.getByText("40 %")).toBeVisible();

    await openLayer("Roads");
    const select = screen.getByRole("combobox", { name: "Style of Roads" });
    expect(select).toHaveTextContent("Default (Grey)");
    const style = () => screen.getByRole("link", { name: /^Edit this style.*Roads/ });
    expect(style()).toHaveAttribute("href", "/layers/l-roads/styles/s-roads");
    await chooseOption(select, "Bold");
    expect(style()).toHaveAttribute("href", "/layers/l-roads/styles/s-roads-2");

    await waitFor(() =>
      expect(canvas.props?.layers).toEqual([
        expect.objectContaining({ slug: "parks", opacity: 0.4, visible: true, styleId: null }),
        expect.objectContaining({ slug: "roads", visible: false, styleId: "s-roads-2" }),
      ]),
    );
  });

  it("opens one drawer at a time, also by number, and draws the map without any (D-202)", async () => {
    renderEditor();
    await ready();
    const region = (name: string) => screen.queryByRole("region", { name });
    await userEvent.keyboard("2");
    expect(region("Basemap")).toBeInTheDocument();
    expect(region("Layers")).not.toBeInTheDocument();
    await userEvent.keyboard("{Escape}");
    expect(region("Basemap")).not.toBeInTheDocument();
    expect(overlaySlugs()).toEqual(["parks", "roads"]);
    await openDrawer("About");
    // A digit in a text field is text.
    await userEvent.type(screen.getByRole("textbox", { name: "Title" }), "1");
    expect(region("About")).toBeInTheDocument();
    expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent("City1");
  });

  it("loads the styles of the layers while their drawer is closed", async () => {
    window.matchMedia = vi.fn(() => ({ matches: true })) as unknown as typeof window.matchMedia;
    try {
      renderEditor();
      await screen.findByTestId("canvas");
      expect(screen.queryByRole("region", { name: "Layers" })).not.toBeInTheDocument();
      await waitFor(() =>
        expect(canvas.props?.layers.map((layer) => layer.styles?.length)).toEqual([1, 2]),
      );
    } finally {
      Reflect.deleteProperty(window, "matchMedia");
    }
  });

  it("asks for the styles of all its layers in one request (D-226)", async () => {
    const { calls } = renderEditor();
    await ready();
    expect(styleCalls(calls).map((call) => call.url)).toEqual([
      "/api/layers?id=l-parks,l-roads&include=styles",
    ]);
    expect(calls.some((call) => call.path.endsWith("/styles"))).toBe(false);

    // A layer that is added: one request again, for the layers the map has now.
    await userEvent.click(screen.getByRole("button", { name: "Add layers" }));
    const dialog = await screen.findByRole("dialog", { name: "Add layers" });
    await userEvent.click(within(dialog).getByRole("checkbox", { name: /Lakes/ }));
    await userEvent.click(within(dialog).getByRole("button", { name: "Add 1 layer" }));
    await waitFor(() => expect(styleCalls(calls)).toHaveLength(2));
    expect(styleCalls(calls)[1]?.url).toBe("/api/layers?id=l-lakes,l-parks,l-roads&include=styles");
    await waitFor(() =>
      expect(canvas.props?.layers.map((layer) => layer.styles?.length)).toEqual([1, 2, 1]),
    );
  });

  it("draws a layer without styles when the answer leaves it out", async () => {
    renderEditor({
      "GET /api/layers": (request) =>
        request.url.includes("include=styles")
          ? { body: { layers: [roads], total: 1 } }
          : { body: { layers: [parks, roads, lakes, dem] } },
    });
    await ready();
    expect(canvas.props?.layers.map((layer) => layer.styles?.length)).toEqual([0, 2]);
  });

  it("undoes and redoes, and Discard can be undone (D-202)", async () => {
    renderEditor();
    await ready();
    const undo = () => screen.getByRole("button", { name: "Undo" });
    expect(undo()).toBeDisabled();
    await fromMenu("Parks", "Move up");
    await fromMenu("Roads", "Remove from map");
    expect(rows()).toEqual(["Parks"]);
    await userEvent.click(undo());
    expect(rows()).toEqual(["Parks", "Roads"]);
    await userEvent.keyboard("{Control>}z{/Control}");
    expect(rows()).toEqual(["Roads", "Parks"]);
    expect(saveButton()).toBeDisabled();
    await userEvent.keyboard("{Control>}{Shift>}z{/Shift}{/Control}");
    expect(rows()).toEqual(["Parks", "Roads"]);
    await userEvent.click(screen.getByRole("button", { name: "Discard" }));
    expect(rows()).toEqual(["Roads", "Parks"]);
    await userEvent.click(undo());
    expect(rows()).toEqual(["Parks", "Roads"]);
  });

  it("says which drawer has something to fix", async () => {
    renderEditor();
    await openDrawer("About");
    await userEvent.clear(screen.getByRole("textbox", { name: "Title" }));
    await openDrawer("Layers");
    expect(screen.getByText("Fix what is marked in About to save.")).toBeVisible();
    expect(screen.getByRole("button", { name: "About" })).toHaveAccessibleDescription(
      "Has something to fix",
    );
  });

  it("re-requests the style for another basemap", async () => {
    renderEditor();
    await ready();
    await openDrawer("Basemap");
    const select = screen.getByRole("combobox", { name: "Basemap" });
    expect(select).toHaveTextContent("Instance default (Liberty)");
    await chooseOption(select, "None");
    expect(canvas.props?.styleUrl).toBe("/pub/maps/city/style.json?plain=true&basemap=none");
    await chooseOption(select, "Dark");
    expect(canvas.props?.styleUrl).toBe("/pub/maps/city/style.json?plain=true&basemap=bm-dark");
    await chooseOption(select, "Instance default (Liberty)");
    expect(canvas.props?.styleUrl).toBe("/pub/maps/city/style.json?plain=true");
  });

  it("gives a layer a style of this map alone, drawn as it is edited (D-205)", async () => {
    let body: MapSaveBody | undefined;
    renderEditor({
      "PUT /api/maps/m1": (request) => {
        body = request.body as MapSaveBody;
        return {
          status: 422,
          body: {
            error: "invalid_style",
            message: "The style of “Parks”: layers[0].type: unknown.",
            layerId: "l-parks",
          },
        };
      },
    });
    await ready();
    const drawn = () => canvas.props?.layers.find((layer) => layer.slug === "parks");
    await openLayer("Parks");
    await chooseOption(
      screen.getByRole("combobox", { name: "Style of Parks" }),
      "For this map only",
    );
    expect(await screen.findByRole("heading", { name: "Parks, on this map" })).toHaveFocus();
    expect(drawn()?.style).toEqual({ layers: [{ id: "a", type: "fill" }] });

    await userEvent.click(screen.getByRole("radio", { name: "JSON" }));
    const json = screen.getByRole("textbox", { name: /JSON/ });
    const next = { layers: [{ id: "mine", type: "line" }] };
    fireEvent.change(json, { target: { value: "{ not yet" } });
    expect(drawn()?.style).toEqual({ layers: [{ id: "a", type: "fill" }] });
    fireEvent.change(json, { target: { value: JSON.stringify(next) } });
    await waitFor(() => expect(drawn()?.style).toEqual(next));

    // Undo changes what the editor shows, too.
    await userEvent.click(screen.getByRole("button", { name: "Undo" }));
    expect(drawn()?.style).toEqual({ layers: [{ id: "a", type: "fill" }] });
    expect((json as HTMLTextAreaElement).value).toContain('"fill"');
    await userEvent.click(screen.getByRole("button", { name: "Redo" }));
    expect((json as HTMLTextAreaElement).value).toContain('"mine"');

    await userEvent.click(saveButton());
    await waitFor(() => expect(body?.layers[0]?.style).toEqual(next));
    expect(await screen.findAllByText(/layers\[0\]\.type: unknown/)).not.toHaveLength(0);

    await userEvent.click(screen.getByRole("button", { name: "All layers" }));
    const select = screen.getByRole("combobox", { name: "Style of Parks" });
    expect(select).toHaveTextContent("For this map only");
    await chooseOption(select, "Default (Green)");
    expect(drawn()?.style).toBeNull();
  });

  it("shows the colours of the basemap that is drawn, before one is chosen", async () => {
    renderEditor();
    await ready();
    await openDrawer("Basemap");
    // Until the style is there: what most basemaps have.
    expect(screen.getByLabelText("Land (as it comes)")).toHaveValue("#f2efe9");
    act(() =>
      canvas.props?.onBasemapLayers?.([
        { id: "ground", type: "background", paint: { "background-color": "rgb(12, 12, 12)" } },
        { id: "sea", type: "fill", "source-layer": "water", paint: { "fill-color": "#1b1b1d" } },
      ]),
    );
    expect(screen.getByLabelText("Land (as it comes)")).toHaveValue("#0c0c0c");
    expect(screen.getByLabelText("Water (as it comes)")).toHaveValue("#1b1b1d");
    // The dark one has no roads to read a colour from.
    expect(screen.getByLabelText("Roads (as it comes)")).toHaveValue("#ffffff");
    act(() => canvas.props?.onBasemapLayers?.(null));
    expect(screen.getByLabelText("Land (as it comes)")).toHaveValue("#f2efe9");
  });

  it("puts a layer under the basemap's names, and changes the basemap and scene (D-205)", async () => {
    let body: MapSaveBody | undefined;
    renderEditor({
      "PUT /api/maps/m1": (request) => {
        body = request.body as MapSaveBody;
        return { body: { map: makeMap({ revision: 4, design: body.design }) } };
      },
    });
    await ready();
    await openLayer("Parks");
    await chooseOption(
      screen.getByRole("combobox", { name: "Where Parks is drawn" }),
      "Under its names",
    );
    await openDrawer("Basemap");
    const water = screen.getByLabelText("Water (as it comes)");
    await userEvent.clear(water);
    await userEvent.type(water, "#112233");
    await userEvent.click(screen.getByRole("button", { name: "Hide roads" }));
    await userEvent.click(screen.getByRole("checkbox", { name: "Globe" }));
    await userEvent.click(screen.getByRole("checkbox", { name: "Own light" }));
    // No elevation layer on the map: nothing to take heights from.
    expect(screen.getByRole("combobox", { name: "3D terrain" })).toBeDisabled();
    await userEvent.click(saveButton());
    await waitFor(() => expect(body?.layers[0]?.below).toBe("names"));
    expect(body?.design).toEqual({
      version: 1,
      basemap: { groups: { water: { color: "#112233" }, roads: { hidden: true } } },
      scene: { globe: true, light: {} },
    });
    await openDrawer("Basemap");
    await userEvent.click(screen.getByRole("button", { name: "Show roads" }));
    await userEvent.click(screen.getByRole("button", { name: "Water: as it comes" }));
    await userEvent.click(screen.getByRole("checkbox", { name: "Globe" }));
    await userEvent.click(screen.getByRole("checkbox", { name: "Own light" }));
    await userEvent.click(saveButton());
    await waitFor(() => expect(body?.design).toBeNull());
  });

  it("uses the current view and fits to the layers", async () => {
    const fit = vi.fn();
    canvas.fitExtent = fit;
    renderEditor({}, makeMap({ view: { center: [1, 2], zoom: 3, bearing: 0, pitch: 0 } }));
    await ready();
    await openDrawer("View");
    await userEvent.click(screen.getByRole("button", { name: "Use current view" }));
    expect(screen.getByTestId("map-view")).toHaveTextContent("52.5200, 13.4000 · zoom 11.5");
    expect(screen.getByText(/^Saved:/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Fit to layers" }));
    expect(screen.getByTestId("map-view")).toHaveTextContent("Fits the layers");
    expect(fit).toHaveBeenCalledWith([0, 0, 20, 20]);
  });

  it("sets the colour behind the map, with and without a page of its own (D-230)", async () => {
    let body: MapSaveBody | undefined;
    const { container } = renderEditor({
      "PUT /api/maps/m1": (request) => {
        body = request.body as MapSaveBody;
        return { body: { map: makeMap({ revision: 4, design: body.design }) } };
      },
    });
    await ready();
    await openDrawer("Basemap");
    const page = () => container.querySelector<HTMLElement>(".karta-page");
    expect(page()?.style.getPropertyValue("--karta-behind")).toBe("");
    const field = screen.getByRole("textbox", { name: "Colour behind the map" });
    await userEvent.type(field, "#101820");
    expect(page()?.style.getPropertyValue("--karta-behind")).toBe("#101820");
    await openDrawer("Layout");
    await userEvent.click(screen.getByRole("button", { name: /^Standard/ }));
    await pageShown();
    expect(page()?.style.getPropertyValue("--karta-behind")).toBe("#101820");
    await userEvent.click(saveButton());
    await findToast("Saved.");
    expect(body?.design?.scene).toEqual({ background: "#101820" });
  });

  it("shows a block's and a panel's id in the Layout drawer, and renames them (D-230)", async () => {
    const design = {
      version: 1 as const,
      css: '[data-id="b-1"] { color: red }',
      panels: [
        {
          id: "p-1",
          place: "top-left" as const,
          blocks: [{ id: "b-1", type: "text" as const, text: "Hello" }],
        },
      ],
    };
    let body: MapSaveBody | undefined;
    const { container } = renderEditor(
      {
        "PUT /api/maps/m1": (request) => {
          body = request.body as MapSaveBody;
          return { body: { map: makeMap({ revision: 4, design: body.design }) } };
        },
      },
      makeMap({ design }),
    );
    await ready();
    await openDrawer("Layout");
    const panels = screen.getByRole("list", { name: "Panels" });
    await userEvent.click(within(panels).getByRole("button", { name: /Hello$/ }));
    const id = await screen.findByRole("textbox", { name: "Id" });
    expect(id).toHaveValue("b-1");
    await userEvent.clear(id);
    await userEvent.type(id, "p-1");
    expect(screen.getByText(/Another panel, block or saved view/)).toBeInTheDocument();
    await userEvent.clear(id);
    await userEvent.type(id, "intro{Enter}");
    // The block stays chosen under its new name, and the page and the CSS have it.
    const renamed = await screen.findByRole("textbox", { name: "Id" });
    expect(renamed).toHaveValue("intro");
    // The keyboard stays in the field, though the settings were drawn anew.
    expect(renamed).toHaveFocus();
    // Undo and redo stay on the block, under the id it then has.
    await userEvent.click(screen.getByRole("button", { name: "Undo" }));
    expect(await screen.findByRole("textbox", { name: "Id" })).toHaveValue("b-1");
    expect(screen.getByRole("textbox", { name: "Text" })).toHaveValue("Hello");
    await userEvent.click(screen.getByRole("button", { name: "Redo" }));
    expect(await screen.findByRole("textbox", { name: "Id" })).toHaveValue("intro");
    await waitFor(() => expect(container.querySelector('[data-id="intro"]')).not.toBeNull());
    expect(container.querySelector('[data-id="b-1"]')).toBeNull();
    await userEvent.click(saveButton());
    await findToast("Saved.");
    expect(body?.design).toEqual({
      version: 1,
      css: '[data-id="intro"] { color: red }',
      panels: [{ ...design.panels[0], blocks: [{ id: "intro", type: "text", text: "Hello" }] }],
    });
  });

  it("shows the visitor's page of a map without a design, and changes nothing", async () => {
    renderEditor();
    await ready();
    const show = screen.getByRole("button", { name: "Show the visitor's page", pressed: false });
    await userEvent.click(show);
    await pageShown();
    expect(show).toHaveAttribute("aria-pressed", "true");
    const screens = screen.getByRole("group", { name: "Show the page as on" });
    await userEvent.click(within(screens).getByRole("button", { name: "Phone" }));
    expect(document.querySelector("[data-screen=phone]")).toBeInTheDocument();
    // Only looked at: nothing to save, and Layout still offers the pages to start with.
    expect(saveButton()).toBeDisabled();
    await openDrawer("Layout");
    expect(screen.getByRole("button", { name: /^Standard/ })).toBeVisible();
    expect(saveButton()).toBeDisabled();

    await userEvent.click(show);
    expect(show).toHaveAttribute("aria-pressed", "false");
    expect(screen.queryByRole("group", { name: "Show the page as on" })).not.toBeInTheDocument();
    expect(screen.getAllByRole("heading", { level: 1, name: "City" })).toHaveLength(1);
  });

  it("designs the map's page in the Layout drawer (D-203)", async () => {
    let body: MapSaveBody | undefined;
    renderEditor({
      "PUT /api/maps/m1": (request) => {
        body = request.body as MapSaveBody;
        return { body: { map: makeMap({ revision: 4, design: body.design }) } };
      },
    });
    await ready();
    await openDrawer("Layout");
    await userEvent.click(screen.getByRole("button", { name: /^Standard/ }));
    // The page shows around the same map.
    await pageShown();
    const panels = screen.getByRole("list", { name: "Panels" });
    expect(within(panels).getAllByRole("button", { name: /^Move .* up$/ })).toHaveLength(7);
    // Beside it, a switch between the two screens it can be shown as on.
    const screens = screen.getByRole("group", { name: "Show the page as on" });
    expect(within(screens).getByRole("button", { name: "Desktop", pressed: true })).toBeVisible();
    await userEvent.click(within(screens).getByRole("button", { name: "Phone" }));
    expect(within(screens).getByRole("button", { name: "Phone", pressed: true })).toBeVisible();
    expect(document.querySelector("[data-screen=phone]")).toBeInTheDocument();
    // One of the two is always on.
    await userEvent.click(within(screens).getByRole("button", { name: "Phone" }));
    expect(within(screens).getByRole("button", { name: "Phone", pressed: true })).toBeVisible();
    await userEvent.click(within(screens).getByRole("button", { name: "Desktop" }));

    // Back to the standard page and on with it again; the pages are folded away meanwhile.
    expect(screen.queryByRole("button", { name: /^Standard/ })).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "More for this layout" }));
    await userEvent.click(
      await screen.findByRole("menuitem", { name: "Back to the standard page" }),
    );
    await userEvent.click(await screen.findByRole("button", { name: "Remove my panels" }));
    await userEvent.click(await screen.findByRole("button", { name: /^Standard/ }));
    await userEvent.click(screen.getByRole("button", { name: "Add panel" }));
    await userEvent.click(screen.getByRole("button", { name: "Add a block" }));
    await userEvent.click(await screen.findByRole("menuitem", { name: "Button" }));
    const label = screen.getByLabelText("Label");
    await userEvent.clear(label);
    await userEvent.type(label, "Our site");
    await chooseOption(screen.getByRole("combobox", { name: "What it does" }), "Open an address");
    await userEvent.type(screen.getByLabelText("Address"), "javascript:x");
    await userEvent.click(saveButton());
    expect(await screen.findByText(/Use an address such as/)).toBeInTheDocument();
    expect(body).toBeUndefined();

    await userEvent.clear(screen.getByLabelText("Address"));
    await userEvent.type(screen.getByLabelText("Address"), "https://example.org");
    await userEvent.click(saveButton());
    await screen.findByText("Saved.");
    expect(body?.design?.panels?.at(-1)).toMatchObject({
      place: "bottom-left",
      blocks: [
        {
          type: "button",
          label: "Our site",
          action: { type: "link", href: "https://example.org" },
        },
      ],
    });
  });

  it("saves the whole draft, bottom first, with the revision", async () => {
    let body: MapSaveBody | undefined;
    const { calls } = renderEditor({
      "PUT /api/maps/m1": (request) => {
        body = request.body as MapSaveBody;
        return {
          body: {
            map: makeMap({
              revision: 4,
              title: body.title,
              layers: [mapLayer(roads), mapLayer(parks)],
              view: body.view,
            }),
          },
        };
      },
    });
    await ready();
    await fromMenu("Parks", "Move up");
    await openDrawer("View");
    await userEvent.click(screen.getByRole("button", { name: "Use current view" }));
    await openDrawer("About");
    const title = screen.getByLabelText("Title");
    await userEvent.clear(title);
    await userEvent.type(title, "Old town");
    await userEvent.click(saveButton());
    await screen.findByText("Saved.");
    expect(body).toEqual({
      revision: 3,
      slug: "city",
      title: "Old town",
      description: null,
      keywords: [],
      basemapId: null,
      noBasemap: false,
      design: null,
      view: { center: [13.4, 52.52], zoom: 11.5, bearing: 0, pitch: 0 },
      layers: [
        {
          layerId: "l-roads",
          styleId: null,
          visible: true,
          opacity: 1,
          groupId: null,
          filter: null,
          interaction: null,
          style: null,
          below: null,
        },
        {
          layerId: "l-parks",
          styleId: null,
          visible: true,
          opacity: 1,
          groupId: null,
          filter: null,
          interaction: null,
          style: null,
          below: null,
        },
      ],
      groups: [],
    });
    expect(calls.filter((call) => call.method === "PUT")).toHaveLength(1);
    expect(saveButton()).toBeDisabled();
  });

  it("saves keywords and then uploads a thumbnail of the canvas (D-122, D-123)", async () => {
    const image = new Blob(["webp"], { type: "image/webp" });
    canvas.capture = vi.fn(async () => image);
    const createObjectURL = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:thumb-1");
    vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
    let body: MapSaveBody | undefined;
    let uploaded: unknown;
    const { calls } = renderEditor(
      {
        "PUT /api/maps/m1": (request) => {
          body = request.body as MapSaveBody;
          return {
            body: {
              map: makeMap({ revision: 4, keywords: body.keywords, visibility: "public" }),
            },
          };
        },
        "PUT /api/maps/m1/thumbnail": (request) => {
          uploaded = request.body;
          return { body: { thumbnailUrl: "/pub/thumbnails/t-1" } };
        },
        "GET /api/maps": { body: { maps: [] } },
      },
      makeMap({ keywords: ["parks"] }),
    );
    await ready();
    await openDrawer("About");
    const keywords = within(screen.getByRole("list", { name: "Keywords added" }));
    expect(keywords.getByText("parks")).toBeInTheDocument();
    await userEvent.type(screen.getByLabelText("Keywords"), "Trees, PARKS,");
    await userEvent.click(saveButton());
    await screen.findByText("Saved.");
    expect(body?.keywords).toEqual(["parks", "Trees"]);
    await waitFor(() => expect(uploaded).toBe(image));
    const upload = calls.find((call) => call.path === "/api/maps/m1/thumbnail");
    expect(upload?.method).toBe("PUT");
    expect(canvas.capture).toHaveBeenCalledTimes(1);
    expect(createObjectURL).toHaveBeenCalledWith(image);
    expect(await screen.findByRole("img", { name: "Thumbnail of the map" })).toHaveAttribute(
      "src",
      "blob:thumb-1",
    );
  });

  it("keeps a picture the author chose at each save, until they ask for the automatic one (D-230)", async () => {
    const shot = new Blob(["webp"], { type: "image/webp" });
    canvas.capture = vi.fn(async () => shot);
    canvas.settled = vi.fn(async () => shot);
    vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:own");
    vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
    let revision = 3;
    const { calls } = renderEditor({
      "PUT /api/maps/m1": (request) => {
        revision += 1;
        return {
          body: {
            map: makeMap({
              revision,
              title: (request.body as MapSaveBody).title,
              thumbnailChosen: true,
              thumbnailUrl: "/pub/thumbnails/t-own",
              panelThumbnailUrl: "/api/maps/m1/thumbnail?v=t-own",
            }),
          },
        };
      },
      "PUT /api/maps/m1/thumbnail": (request) => ({
        body: request.url.includes("automatic=true")
          ? { thumbnailUrl: "/pub/thumbnails/t-auto", chosen: false }
          : { thumbnailUrl: "/pub/thumbnails/t-own", chosen: true },
      }),
      "GET /api/maps": { body: { maps: [] } },
    });
    const pictures = () =>
      calls.filter((c) => c.path.endsWith("/thumbnail")).map((c) => `${c.method} ${c.url}`);
    const OWN = "PUT /api/maps/m1/thumbnail";
    const BACK = "PUT /api/maps/m1/thumbnail?automatic=true&replace=true";
    const choose = async () => {
      const file = new File(["mine"], "mine.png", { type: "image/png" });
      await userEvent.upload(screen.getByLabelText("A picture for the thumbnail"), file);
      expect(await screen.findByText(/A chosen picture/)).toBeInTheDocument();
      return file;
    };
    await ready();
    await openDrawer("About");
    const file = await choose();
    expect(pictures()).toEqual([OWN]);
    expect(calls.find((c) => c.path.endsWith("/thumbnail"))?.body).toBe(file);
    expect(screen.getByRole("img", { name: "Thumbnail of the map" })).toHaveAttribute(
      "src",
      "blob:own",
    );

    // A save sends no picture of the canvas, and takes none.
    await userEvent.type(screen.getByLabelText("Title"), "!");
    await userEvent.click(saveButton());
    await findToast("Saved.");
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(canvas.capture).not.toHaveBeenCalled();
    expect(pictures()).toEqual([OWN]);

    // Back to the automatic one, with unsaved changes: the chosen picture stays until
    // the save, so a public map is never without one. Nothing is deleted.
    await userEvent.type(screen.getByLabelText("Title"), "?");
    await userEvent.click(screen.getByRole("button", { name: "Back to the automatic picture" }));
    expect(screen.getByText("A new picture is taken at your next save.")).toBeInTheDocument();
    expect(screen.getByRole("img", { name: "Thumbnail of the map" })).toBeInTheDocument();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(canvas.settled).not.toHaveBeenCalled();
    expect(pictures()).toEqual([OWN]);
    // Taken back: a save then keeps the picture as before.
    await userEvent.click(screen.getByRole("button", { name: "Keep this picture" }));
    expect(screen.getByText(/A chosen picture/)).toBeInTheDocument();
    await userEvent.click(saveButton());
    await waitFor(() => expect(saveButton()).toBeDisabled());
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(canvas.capture).not.toHaveBeenCalled();
    expect(pictures()).toEqual([OWN]);

    await userEvent.type(screen.getByLabelText("Title"), "?");
    await userEvent.click(screen.getByRole("button", { name: "Back to the automatic picture" }));
    await userEvent.click(saveButton());
    await waitFor(() => expect(pictures()).toEqual([OWN, BACK]));
    expect(canvas.capture).toHaveBeenCalledTimes(1);
    expect(await screen.findByText(/Taken from the map each time you save/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Use a picture" })).toBeInTheDocument();

    // Without unsaved changes it is taken at once, of the map as saved.
    await choose();
    expect(pictures()).toEqual([OWN, BACK, OWN]);
    await userEvent.click(screen.getByRole("button", { name: "Back to the automatic picture" }));
    await waitFor(() => expect(pictures()).toEqual([OWN, BACK, OWN, BACK]));
    expect(canvas.settled).toHaveBeenCalledTimes(1);
    expect(calls.some((call) => call.method === "DELETE")).toBe(false);
    expect(await screen.findByText(/Taken from the map each time you save/)).toBeInTheDocument();
  });

  it("keeps the chosen picture and says why when the automatic one can't be taken (D-230)", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    canvas.settled = vi.fn(async () => {
      throw new DOMException("Tainted canvases may not be exported.", "SecurityError");
    });
    const chosen = {
      thumbnailChosen: true,
      thumbnailUrl: "/pub/thumbnails/t-own",
      panelThumbnailUrl: "/api/maps/m1/thumbnail?v=t-own",
    };
    const { calls } = renderEditor({}, makeMap(chosen));
    await ready();
    await openDrawer("About");
    await userEvent.click(screen.getByRole("button", { name: "Back to the automatic picture" }));
    await findToast(/The basemap does not allow taking a picture of the map/);
    expect(calls.some((call) => call.path.endsWith("/thumbnail"))).toBe(false);
    expect(screen.getByText(/A chosen picture/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Back to the automatic picture" })).toBeEnabled();
  });

  it("takes no picture of a map that came with a chosen one, and shows that one (D-230)", async () => {
    canvas.capture = vi.fn(async () => new Blob(["webp"], { type: "image/webp" }));
    const chosen = {
      thumbnailChosen: true,
      thumbnailUrl: "/pub/thumbnails/t-script",
      panelThumbnailUrl: "/api/maps/m1/thumbnail?v=t-script",
    };
    const { calls } = renderEditor(
      {
        "PUT /api/maps/m1": { body: { map: makeMap({ revision: 4, title: "City!", ...chosen }) } },
        "GET /api/maps": { body: { maps: [] } },
      },
      makeMap(chosen),
    );
    await ready();
    await openDrawer("About");
    // A private map's picture too.
    expect(screen.getByRole("img", { name: "Thumbnail of the map" })).toHaveAttribute(
      "src",
      "/api/maps/m1/thumbnail?v=t-script",
    );
    await userEvent.type(screen.getByLabelText("Title"), "!");
    await userEvent.click(saveButton());
    await findToast("Saved.");
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(canvas.capture).not.toHaveBeenCalled();
    expect(calls.some((call) => call.path.endsWith("/thumbnail"))).toBe(false);
  });

  it("saves the map even when the thumbnail cannot be taken or sent", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    canvas.capture = vi.fn(async () => {
      throw new DOMException("Tainted canvases may not be exported.", "SecurityError");
    });
    const { calls } = renderEditor({
      "PUT /api/maps/m1": { body: { map: makeMap({ revision: 4, title: "Old town" }) } },
      "GET /api/maps": { body: { maps: [] } },
    });
    await ready();
    await openDrawer("About");
    const title = screen.getByLabelText("Title");
    await userEvent.clear(title);
    await userEvent.type(title, "Old town");
    await userEvent.click(saveButton());
    await screen.findByText("Saved.");
    await waitFor(() => expect(warn).toHaveBeenCalled());
    expect(calls.some((call) => call.path.endsWith("/thumbnail"))).toBe(false);
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    warn.mockRestore();
  });

  it("warns that old links stop working when the slug changes", async () => {
    renderEditor();
    await ready();
    await openDrawer("About");
    const slug = screen.getByLabelText("Slug");
    await userEvent.clear(slug);
    await userEvent.type(slug, "old-town");
    expect(screen.getByText(/Links with the old slug \(city\) stop working/)).toBeInTheDocument();
    await userEvent.type(slug, "!");
    expect(screen.getByText(/Lowercase letters, digits/)).toBeInTheDocument();
    expect(saveButton()).toBeDisabled();
  });

  it("asks before a save lets teams read layers, and keeps the changes on Cancel (D-168)", async () => {
    const { calls } = renderEditor({
      "PUT /api/maps/m1": ({ body }) =>
        (body as { grantLayers?: boolean }).grantLayers
          ? { body: { map: makeMap({ revision: 4 }) } }
          : {
              status: 409,
              body: {
                error: "share_grants_layers",
                message: "x",
                teams: [{ id: "t1", name: "Field", layers: [{ id: "l-roads", title: "Roads" }] }],
              },
            },
    });
    await ready();
    await userEvent.click(screen.getByRole("button", { name: "Show Roads" }));
    await userEvent.click(saveButton());
    const name = "Let these teams read the layers?";
    let dialog = await screen.findByRole("alertdialog", { name });
    expect(dialog).toHaveTextContent("Field will read Roads through this map");
    await userEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument());
    expect(screen.getByText("Unsaved changes")).toBeInTheDocument();
    expect(saveButton()).toBeEnabled();

    await userEvent.click(saveButton());
    dialog = await screen.findByRole("alertdialog", { name });
    await userEvent.click(
      within(dialog).getByRole("button", { name: "Save and grant these layers" }),
    );
    await waitFor(() => expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument());
    const puts = calls.filter((c) => c.method === "PUT" && c.path === "/api/maps/m1");
    expect(puts.map((c) => (c.body as { grantLayers?: boolean }).grantLayers)).toEqual([
      undefined,
      undefined,
      true,
    ]);
    await waitFor(() => expect(screen.queryByText("Unsaved changes")).not.toBeInTheDocument());
  });

  it("offers to reload or keep editing when someone else saved", async () => {
    let revision = 3;
    renderEditor({
      "GET /api/maps/m1": () => ({
        body: { map: makeMap({ revision, title: `City r${revision}` }) },
      }),
      "PUT /api/maps/m1": { status: 409, body: { error: "map_changed", message: "Changed." } },
    });
    await ready();
    await userEvent.click(screen.getByRole("button", { name: "Show Roads" }));
    await userEvent.click(saveButton());
    let dialog = await screen.findByRole("alertdialog", { name: "Someone else saved this map" });
    await userEvent.click(within(dialog).getByRole("button", { name: "Keep editing" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(screen.getByRole("button", { name: "Show Roads" })).toHaveAttribute(
      "aria-pressed",
      "false",
    );

    revision = 5;
    await userEvent.click(saveButton());
    dialog = await screen.findByRole("alertdialog", { name: "Someone else saved this map" });
    await userEvent.click(within(dialog).getByRole("button", { name: "Reload" }));
    expect(await screen.findByRole("heading", { name: "City r5" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Show Roads" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    expect(saveButton()).toBeDisabled();
  });

  it("offers a reload when something on the map was deleted meanwhile", async () => {
    renderEditor({
      "PUT /api/maps/m1": {
        status: 422,
        body: { error: "style_not_found", message: "Style not found." },
      },
    });
    await ready();
    await openLayer("Roads");
    await chooseOption(screen.getByRole("combobox", { name: "Style of Roads" }), "Bold");
    await userEvent.click(saveButton());
    const dialog = await screen.findByRole("alertdialog", {
      name: "Something on this map was deleted",
    });
    expect(within(dialog).getByText(/was deleted meanwhile/)).toBeInTheDocument();
    expect(within(dialog).getByRole("button", { name: "Reload" })).toBeInTheDocument();
  });

  it("asks before leaving while changes are not on the server", async () => {
    // The guard compares links with the browser's address, which the memory router does not set.
    window.history.replaceState(null, "", "/maps/m1");
    const { current } = renderEditor();
    await ready();
    await fromMenu("Parks", "Remove from map");
    expect(rows()).toEqual(["Roads"]);
    await userEvent.click(screen.getByRole("link", { name: "Maps" }));
    const dialog = await screen.findByRole("alertdialog", { name: "Leave without saving?" });
    expect(within(dialog).getByText(/not kept yet/)).toBeInTheDocument();
    expect(current()).toBe("/maps/m1");
    await userEvent.click(within(dialog).getByRole("button", { name: "Leave" }));
    expect(current()).toBe("/maps");
    window.history.replaceState(null, "", "/");
  });

  it("keeps the draft on the server, so leaving asks nothing (D-207)", async () => {
    window.history.replaceState(null, "", "/maps/m1");
    const { current, calls } = renderEditor({
      "GET /api/maps/m1/draft": { body: { draft: null } },
      "PUT /api/maps/m1/draft": { body: { id: "d1", version: 1 } },
    });
    await ready();
    await fromMenu("Parks", "Remove from map");
    await waitFor(
      () =>
        expect(calls.some((c) => c.path === "/api/maps/m1/draft" && c.method === "PUT")).toBe(true),
      { timeout: 2000 },
    );
    await screen.findByTitle(/Kept for you/);
    await userEvent.click(screen.getByRole("link", { name: "Maps" }));
    expect(current()).toBe("/maps");
    window.history.replaceState(null, "", "/");
  });

  it("offers changes from before; starting from the saved map can be undone", async () => {
    const { layers, groups } = makeMap();
    const doc = {
      title: "Left here",
      slug: "city",
      description: "",
      keywords: [],
      basemapId: null,
      noBasemap: false,
      view: null,
      layers: layers.map(({ layerId, styleId, visible, opacity, groupId, filter }) => ({
        layerId,
        styleId,
        visible,
        opacity,
        groupId,
        filter,
      })),
      groups,
    };
    const draft = { id: "d1", version: 2, baseRevision: 2, doc, updatedAt: "2026-12-24T10:00:00Z" };
    renderEditor({
      "GET /api/maps/m1/draft": { body: { draft } },
      "PUT /api/maps/m1/draft": { body: { id: "d1", version: 3 } },
    });
    const dialog = await screen.findByRole("alertdialog", { name: "Go on with your changes?" });
    expect(dialog).toHaveTextContent("your version replaces theirs");
    await userEvent.click(within(dialog).getByRole("button", { name: "Start from the saved map" }));
    const heading = () => screen.getByRole("heading", { level: 1 });
    await waitFor(() => expect(heading()).toHaveTextContent("City"));
    await userEvent.click(screen.getByRole("button", { name: "Undo" }));
    expect(heading()).toHaveTextContent("Left here");
    expect(saveButton()).toBeEnabled();
  });

  describe("coming back to the map (D-267)", () => {
    const heading = () => screen.getByRole("heading", { level: 1 });
    const doc = () => {
      const { layers, groups } = makeMap();
      return {
        title: "Left here",
        slug: "city",
        description: "",
        keywords: [],
        basemapId: null,
        noBasemap: false,
        view: null,
        layers: layers.map(({ closed, filterProblem, layer, styleName, ...rest }) => rest),
        groups,
      };
    };
    const kept = (baseRevision = makeMap().revision) => ({
      "GET /api/maps/m1/draft": {
        body: {
          draft: { id: "d1", version: 2, baseRevision, doc: doc(), updatedAt: "2026-12-24T10:00Z" },
        },
      },
      "PUT /api/maps/m1/draft": { body: { id: "d1", version: 3 } },
    });
    const remember = (version: number) =>
      useLastMap.setState({ last: { userId: "u1", mapId: "m1", draft: { id: "d1", version } } });

    it("goes on with the changes of this tab without asking; Undo leads to the saved map", async () => {
      remember(2);
      renderEditor(kept());
      await waitFor(() => expect(heading()).toHaveTextContent("Left here"));
      expect(screen.queryByRole("alertdialog")).toBeNull();
      await userEvent.click(screen.getByRole("button", { name: "Undo" }));
      expect(heading()).toHaveTextContent("City");
    });

    it.each([
      ["another tab changed the draft", 1, undefined],
      ["someone saved the map", 2, 1],
    ])("asks when %s", async (_why, version, baseRevision) => {
      remember(version);
      renderEditor(kept(baseRevision));
      expect(
        await screen.findByRole("alertdialog", { name: "Go on with your changes?" }),
      ).toBeVisible();
    });

    it("notes the draft that it keeps", async () => {
      renderEditor({
        "GET /api/maps/m1/draft": { body: { draft: null } },
        "PUT /api/maps/m1/draft": { body: { id: "d7", version: 1 } },
      });
      await ready();
      await userEvent.click(screen.getByRole("button", { name: "Show Roads" }));
      await waitFor(() =>
        expect(useLastMap.getState().last).toMatchObject({
          mapId: "m1",
          draft: { id: "d7", version: 1 },
        }),
      );
    });

    it("puts the layers of an upload on top of the kept changes, once", async () => {
      remember(2);
      const { current } = renderEditor(kept(), makeMap(), STYLES, "/maps/m1?add=l-lakes,l-gone");
      expect(await findToast("“Lakes” is on the map. Save to keep it.")).toBeVisible();
      expect(rows()[0]).toBe("Lakes");
      expect(heading()).toHaveTextContent("Left here");
      expect(current()).toBe("/maps/m1");
      expect(saveButton()).toBeEnabled();
    });

    it("adds them also where no draft is kept", async () => {
      renderEditor({}, makeMap(), STYLES, "/maps/m1?add=l-lakes");
      expect(await findToast("“Lakes” is on the map. Save to keep it.")).toBeVisible();
    });

    it("offers an upload among the layers to add, and only to those who may", async () => {
      renderEditor();
      await ready();
      await userEvent.click(screen.getByRole("button", { name: "Add layers" }));
      expect(await screen.findByRole("link", { name: "Upload data" })).toHaveAttribute(
        "href",
        "/layers/new?source=upload&map=m1",
      );
      cleanup();
      user.canAdminister = false;
      renderEditor({}, makeMap({ owner: { id: "u1", name: "A" } }));
      await ready();
      await userEvent.click(screen.getByRole("button", { name: "Add layers" }));
      await screen.findByRole("dialog", { name: "Add layers" });
      expect(screen.queryByRole("link", { name: "Upload data" })).toBeNull();
    });

    it("leads to the list when the remembered map is gone", async () => {
      const gone = {
        "GET /api/maps/m1": { status: 404, body: { error: { code: "not_found", message: "x" } } },
      };
      remember(2);
      const { current } = renderEditor(gone);
      await waitFor(() => expect(current()).toBe("/maps"));
      expect(useLastMap.getState().last).toBeNull();
    });
  });

  describe("History (D-217)", () => {
    const createdAt = "2026-12-03T10:00:00Z";
    const VERSIONS = {
      versions: [
        { id: "v1", name: "Launch", createdAt, by: { id: "u1", name: "A" }, current: false },
      ],
      next: null,
    };
    const NOTHING = { layers: 0, styles: 0, basemap: false };
    const heading = () => screen.getByRole("heading", { level: 1 });
    /** The map as the version has it. */
    const earlier = (more: Partial<KartaMap> = {}) =>
      makeMap({ revision: 4, title: "Old town", layers: [mapLayer(roads)], ...more });
    const restoreRoutes = (map = earlier(), leftOut = NOTHING): StubRoutes => ({
      "GET /api/maps": { body: { maps: [] } },
      "GET /api/maps/m1/versions": { body: VERSIONS },
      "POST /api/maps/m1/versions/v1/restore": { body: { map, leftOut } },
    });
    async function restore() {
      await openDrawer("History");
      await userEvent.click(await screen.findByRole("button", { name: "Restore “Launch”" }));
      const dialog = await screen.findByRole("alertdialog", { name: "Restore this version?" });
      await userEvent.click(within(dialog).getByRole("button", { name: "Restore" }));
      await waitFor(() => expect(dialog).not.toBeInTheDocument());
    }

    it("restores a version over unsaved changes, and Undo brings them back", async () => {
      const { calls } = renderEditor(restoreRoutes());
      await ready();
      await fromMenu("Roads", "Remove from map");
      await restore();
      await findToast("Restored “Launch”.");
      expect(calls.find((call) => call.method === "POST")?.body).toEqual({ revision: 3 });
      expect(heading()).toHaveTextContent("Old town");
      expect(overlaySlugs()).toEqual(["roads"]);
      expect(saveButton()).toBeDisabled();
      // The list is asked for again: the restore made a version.
      await waitFor(() =>
        expect(calls.filter((c) => c.path === "/api/maps/m1/versions")).toHaveLength(2),
      );
      await userEvent.click(screen.getByRole("button", { name: "Undo" }));
      expect(heading()).toHaveTextContent("City");
      expect(overlaySlugs()).toEqual(["parks"]);
      expect(saveButton()).toBeEnabled();
    });

    it("says what was left out", async () => {
      renderEditor(restoreRoutes(earlier(), { layers: 1, styles: 0, basemap: true }));
      await ready();
      await restore();
      await findToast("Restored “Launch”, but not all of it");
      await findToast(/^1 layer was left out/);
      await findToast(/the default basemap/);
    });

    it("offers to reload when someone saved the map meanwhile", async () => {
      renderEditor({
        ...restoreRoutes(),
        "POST /api/maps/m1/versions/v1/restore": {
          status: 409,
          body: { error: "map_changed", message: "x" },
        },
      });
      await ready();
      await restore();
      const name = "Someone else saved this map";
      const dialog = await screen.findByRole("alertdialog", { name });
      await userEvent.click(within(dialog).getByRole("button", { name: "Keep editing" }));
      await waitFor(() => expect(heading()).toHaveTextContent("City"));
    });

    it("sends the layers that visitors may see, and is no conflict", async () => {
      const { calls } = renderEditor(
        {
          ...restoreRoutes(),
          "POST /api/maps/m1/versions/v1/restore": ({ body }) =>
            (body as { openLayers?: string[] }).openLayers
              ? { body: { map: earlier({ visibility: "public" }), leftOut: NOTHING } }
              : {
                  status: 409,
                  body: {
                    error: "layers_would_open",
                    message: "x",
                    layers: [{ id: "l-roads", title: "Roads" }],
                  },
                },
        },
        makeMap({ visibility: "public" }),
      );
      await ready();
      await openDrawer("History");
      await userEvent.click(await screen.findByRole("button", { name: "Restore “Launch”" }));
      const dialog = await screen.findByRole("alertdialog", { name: "Restore this version?" });
      await userEvent.click(within(dialog).getByRole("button", { name: "Restore" }));
      await userEvent.click(
        await within(dialog).findByRole("button", { name: "Restore and show them" }),
      );
      await findToast("Restored “Launch”.");
      expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
      expect(calls.filter((call) => call.method === "POST").map((call) => call.body)).toEqual([
        { revision: 3 },
        { revision: 3, openLayers: ["l-roads"] },
      ]);
    });

    it("asks for the basemap by name once another was restored, also after Undo", async () => {
      renderEditor(restoreRoutes(earlier({ basemapId: "bm-dark" })));
      await ready();
      await restore();
      await waitFor(() => expect(canvas.props?.styleUrl).toMatch(/&basemap=bm-dark$/));
      await userEvent.click(screen.getByRole("button", { name: "Undo" }));
      expect(canvas.props?.styleUrl).toMatch(/&basemap=bm-liberty$/);
    });

    it("uploads a new picture once the canvas shows the saved map, and none of changes", async () => {
      const image = new Blob(["webp"], { type: "image/webp" });
      const waits: { signal: AbortSignal; done: (image: Blob) => void }[] = [];
      canvas.settled = (signal) => new Promise((done) => waits.push({ signal, done }));
      const { calls } = renderEditor({
        ...restoreRoutes(),
        "PUT /api/maps/m1/thumbnail": { body: { thumbnailUrl: null } },
      });
      const uploads = () => calls.filter((call) => call.path.endsWith("/thumbnail"));
      await ready();
      expect(waits).toHaveLength(0);
      await restore();
      await waitFor(() => expect(waits.length).toBeGreaterThan(0));
      const first = waits.at(-1);
      expect(first?.signal.aborted).toBe(false);
      await userEvent.click(screen.getByRole("button", { name: "Undo" }));
      expect(first?.signal.aborted).toBe(true);
      first?.done(image);
      const count = waits.length;
      await userEvent.click(screen.getByRole("button", { name: "Redo" }));
      await waitFor(() => expect(waits.length).toBeGreaterThan(count));
      expect(uploads()).toHaveLength(0);
      waits.at(-1)?.done(image);
      await waitFor(() => expect(uploads()).toHaveLength(1));
      expect(uploads()[0]?.body).toBe(image);
    });

    it("sends no picture of the map as it was before the restore", async () => {
      let taken: (image: Blob) => void = () => {};
      canvas.capture = () =>
        new Promise((resolve) => {
          taken = resolve;
        });
      const { calls } = renderEditor({
        ...restoreRoutes(earlier({ revision: 5 })),
        "PUT /api/maps/m1": { body: { map: makeMap({ revision: 4, title: "City!" }) } },
      });
      await ready();
      await openDrawer("About");
      await userEvent.type(screen.getByRole("textbox", { name: "Title" }), "!");
      await userEvent.click(saveButton());
      await findToast("Saved.");
      await restore();
      taken(new Blob(["old"], { type: "image/webp" }));
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(calls.some((call) => call.path.endsWith("/thumbnail"))).toBe(false);
    });

    it("isn't there for a map one may only look at", async () => {
      user.canAdminister = false;
      renderEditor(
        {},
        makeMap({ visibility: "public", owner: { id: "u9", name: "Ada" }, canEdit: false }),
      );
      await screen.findByRole("button", { name: "About" });
      expect(screen.queryByRole("button", { name: "History" })).not.toBeInTheDocument();
      await userEvent.keyboard("8");
      expect(screen.queryByRole("region", { name: "History" })).not.toBeInTheDocument();
    });
  });

  it("opens the preview in a new tab", async () => {
    const tab = { location: { href: "" }, close: vi.fn() };
    vi.stubGlobal(
      "open",
      vi.fn(() => tab),
    );
    renderEditor({
      "GET /api/maps/m1/draft": { body: { draft: null } },
      "PUT /api/maps/m1/draft": { body: { id: "d1", version: 1 } },
    });
    await ready();
    await userEvent.click(screen.getByRole("button", { name: "Preview" }));
    await waitFor(() => expect(tab.location.href).toBe("/preview/d1"));
    expect(await screen.findByRole("button", { name: "Preview follows my view" })).toHaveAttribute(
      "aria-pressed",
      "false",
    );
  });

  it("opens Share, and a visibility change keeps the draft", async () => {
    const { calls } = renderEditor({
      "GET /api/api-keys": { body: { keys: [] } },
      "GET /api/maps": { body: { maps: [] } },
      "POST /api/maps/m1/visibility": {
        body: { map: makeMap({ visibility: "public", revision: 3, title: "Changed elsewhere" }) },
      },
    });
    await ready();
    await openDrawer("About");
    await userEvent.clear(screen.getByRole("textbox", { name: "Title" }));
    await userEvent.type(screen.getByRole("textbox", { name: "Title" }), "Town");
    await userEvent.click(screen.getByRole("button", { name: "Share" }));
    const share = await screen.findByRole("dialog", { name: "Share “City”" });
    await userEvent.click(within(share).getByRole("radio", { name: /Public/ }));
    const confirm = await screen.findByRole("alertdialog", { name: "Make this map public?" });
    await userEvent.click(within(confirm).getByRole("button", { name: "Make public" }));
    await waitFor(() => expect(within(share).getByRole("radio", { name: /Public/ })).toBeChecked());
    expect(calls.find((call) => call.path === "/api/maps/m1/visibility")?.body).toEqual({
      visibility: "public",
    });
    await userEvent.click(within(share).getByRole("button", { name: "Close" }));
    expect(screen.getByText("Public")).toBeInTheDocument();
    // The draft's edits stay, and only the visibility was taken from the answer.
    expect(screen.getByRole("textbox", { name: "Title" })).toHaveValue("Town");
    expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent("Town");
  });

  it("lets non-admins edit their own map, and share it with teams only (D-085, D-133)", async () => {
    user.canAdminister = false;
    renderEditor(
      { "GET /api/maps/m1/teams": { body: { teams: [] } } },
      makeMap({ owner: { id: "u1", name: "A" }, canEdit: true, canMakePublic: false }),
    );
    expect(await screen.findByRole("heading", { level: 1 })).toHaveTextContent("City");
    expect(screen.getByRole("button", { name: "Save" })).toBeInTheDocument();
    await openDrawer("About");
    expect(screen.getByRole("textbox", { name: "Title" })).toBeEnabled();
    await userEvent.click(screen.getByRole("button", { name: "Share" }));
    const share = await screen.findByRole("dialog", { name: /Share/ });
    expect(within(share).getByRole("region", { name: "Teams" })).toBeInTheDocument();
    expect(within(share).queryByRole("region", { name: "Visibility" })).not.toBeInTheDocument();
  });

  it.each([
    ["make_public_required", /managed by a team of yours that may make layers public/],
    ["row_rule_admin_only", /has a row rule, which a public map would bypass/],
  ])("explains %s when a public map is saved (D-170)", async (error, text) => {
    renderEditor(
      { "PUT /api/maps/m1": { status: 403, body: { error, message: "x" } } },
      makeMap({ visibility: "public" }),
    );
    await openDrawer("About");
    const title = await screen.findByRole("textbox", { name: "Title" });
    await userEvent.type(title, "!");
    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    await findToast(text);
  });

  it("opens someone else's public map read-only", async () => {
    user.canAdminister = false;
    renderEditor(
      {},
      makeMap({ visibility: "public", owner: { id: "u9", name: "Ada" }, canEdit: false }),
    );
    expect(await screen.findByText(/Ada's map\. You can look, but not change it\./)).toBeVisible();
    expect(screen.queryByRole("button", { name: "Save" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Share" })).not.toBeInTheDocument();
    await openDrawer("About");
    expect(screen.getByRole("textbox", { name: "Title" })).toBeDisabled();
    await openDrawer("View");
    expect(screen.getByRole("button", { name: "Use current view" })).toBeDisabled();
  });

  it("locks the owner's own map once an admin made a map key for it (D-113)", async () => {
    user.canAdminister = false;
    renderEditor(
      {},
      makeMap({ owner: { id: "u1", name: "Me" }, activeKeyCount: 1, canEdit: false }),
    );
    expect(
      await screen.findByText("Your map has an active map key, so only admins can change it."),
    ).toBeVisible();
    expect(screen.queryByRole("button", { name: "Save" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Make private" })).not.toBeInTheDocument();
  });

  it("says every reason admins hold the owner's public map, and offers no way out (D-170)", async () => {
    user.canAdminister = false;
    renderEditor(
      {},
      makeMap({
        owner: { id: "u1", name: "Me" },
        visibility: "public",
        activeKeyCount: 2,
        teams: [{ id: "t1", name: "Field", grants: true }],
        canEdit: false,
        canMakePublic: false,
      }),
    );
    expect(
      await screen.findByText(
        "Your map has an active map key and is shared with a team by an admin, so only admins can change it.",
      ),
    ).toBeVisible();
    expect(screen.queryByRole("button", { name: "Make private" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Share" })).not.toBeInTheDocument();
  });

  it.each(["editor", "Share dialog"])(
    "lets the owner make a public map they can't edit private, from the %s (D-170)",
    async (from) => {
      user.canAdminister = false;
      const locked = makeMap({
        owner: { id: "u1", name: "Me" },
        visibility: "public",
        canEdit: false,
        canMakePublic: false,
      });
      const { calls } = renderEditor(
        {
          "POST /api/maps/m1/visibility": {
            body: { map: { ...locked, visibility: "private", canEdit: true } },
          },
        },
        locked,
      );
      expect(await screen.findByText(/You can still make it private, or delete it/)).toBeVisible();
      if (from === "editor") {
        await userEvent.click(screen.getByRole("button", { name: "Make private" }));
      } else {
        await userEvent.click(screen.getByRole("button", { name: "Share" }));
        const share = await screen.findByRole("dialog", { name: /Share/ });
        expect(within(share).queryByRole("region", { name: "Teams" })).not.toBeInTheDocument();
        await userEvent.click(within(share).getByRole("radio", { name: /Private/ }));
      }
      await waitFor(() =>
        expect(calls.find((call) => call.path === "/api/maps/m1/visibility")?.body).toEqual({
          visibility: "private",
        }),
      );
      // It is theirs to edit again.
      expect(await screen.findByText("Save")).toBeInTheDocument();
    },
  );

  describe("closed layers of a public map (D-170)", () => {
    const hidden = {
      ...mapLayer(parks),
      closed: true,
      layer: {
        id: parks.id,
        slug: null,
        title: null,
        geometryType: null,
        kind: null,
        visibility: "private" as const,
      },
    };
    const closedMap = (layers: KartaMap["layers"]) =>
      makeMap({
        owner: { id: "u1", name: "Me" },
        visibility: "public",
        canEdit: false,
        canEditWithoutClosed: true,
        canMakePublic: false,
        layers,
      });
    /** What the owner reads: not parks. */
    const readable = { "GET /api/layers": { body: { layers: [roads, lakes] } } };

    it("have to come off before the owner can save, and only then is a thumbnail sent", async () => {
      user.canAdminister = false;
      canvas.capture = vi.fn(async () => new Blob(["x"], { type: "image/webp" }));
      const after = {
        ...closedMap([]),
        layers: [mapLayer(lakes)],
        canEdit: true,
        canEditWithoutClosed: false,
      };
      const { calls } = renderEditor(
        { ...readable, "PUT /api/maps/m1": { body: { map: after } } },
        closedMap([hidden, { ...mapLayer(roads), closed: true }, mapLayer(lakes)]),
      );
      expect(
        await screen.findByText(
          "Visitors no longer see “Roads” and a layer you can't see; remove them to save.",
        ),
      ).toBeVisible();
      await waitFor(() => expect(overlaySlugs()).toEqual(["roads", "lakes"]));
      expect(rows()).toEqual(["Lakes", "Roads", "a layer you can't see"]);
      expect(screen.getAllByText("Visitors no longer see this layer.")).toHaveLength(2);
      expect(styleCalls(calls).some((call) => call.url.includes(parks.id))).toBe(false);

      await fromMenu("a layer you can't see", "Remove from map");
      expect(screen.getByText("Visitors no longer see “Roads”; remove it to save.")).toBeVisible();
      expect(saveButton()).toBeDisabled();
      expect(canvas.capture).not.toHaveBeenCalled();

      await fromMenu("Roads", "Remove from map");
      expect(screen.queryByText(/to save\./)).not.toBeInTheDocument();
      await userEvent.click(saveButton());
      await waitFor(() =>
        expect(calls.some((call) => call.path === "/api/maps/m1/thumbnail")).toBe(true),
      );
      const order = calls.filter((call) => call.method === "PUT").map((call) => call.path);
      expect(order).toEqual(["/api/maps/m1", "/api/maps/m1/thumbnail"]);
      const body = calls.find((call) => call.path === "/api/maps/m1" && call.method === "PUT")
        ?.body as { layers: { layerId: string }[] };
      expect(body.layers.map((item) => item.layerId)).toEqual([lakes.id]);
    });

    it("leave the Share dialog with making the map private, which shows them again", async () => {
      user.canAdminister = false;
      const map = closedMap([hidden, mapLayer(roads)]);
      renderEditor(
        {
          ...readable,
          "POST /api/maps/m1/visibility": {
            body: {
              map: {
                ...map,
                visibility: "private",
                canEdit: true,
                canEditWithoutClosed: false,
                layers: map.layers.map((item) => ({ ...item, closed: false })),
              },
            },
          },
        },
        map,
      );
      await userEvent.click(await screen.findByRole("button", { name: "Share" }));
      const share = await screen.findByRole("dialog", { name: /Share/ });
      expect(within(share).queryByRole("region", { name: "Teams" })).not.toBeInTheDocument();
      await userEvent.click(within(share).getByRole("radio", { name: /Private/ }));
      await waitFor(() => expect(screen.queryByText(/Visitors no longer see/)).toBeNull());
    });

    it("are marked for an admin, whose save opens them again", async () => {
      renderEditor(
        {},
        makeMap({
          visibility: "public",
          canEdit: true,
          layers: [{ ...mapLayer(parks), closed: true }, mapLayer(roads)],
        }),
      );
      await ready();
      expect(
        screen.getByText(
          "Visitors no longer see this layer. Saving the map shows it to them again.",
        ),
      ).toBeVisible();
      await openDrawer("About");
      await userEvent.type(screen.getByRole("textbox", { name: "Title" }), "!");
      expect(saveButton()).toBeEnabled();
    });
  });

  it("shows each visible layer's legend for the style chosen on the map", async () => {
    const classes = {
      ...style("s-roads-2", "l-roads", "Classes"),
      spec: {
        layers: [
          {
            id: "line",
            type: "line",
            paint: { "line-color": ["match", ["get", "kind"], "a", "#f00", "b", "#0f0", "#999"] },
          },
        ],
        metadata: { "karta:legend": { labels: { "value:a": "Primary road" } } },
      },
    };
    renderEditor({}, makeMap(), {
      ...STYLES,
      "l-roads": [style("s-roads", "l-roads", "Grey", true), classes],
    });
    await ready();
    const row = () => screen.getByRole("listitem", { name: "Roads" });
    await openLayer("Roads");
    expect(within(row()).queryByRole("button", { name: "Legend" })).not.toBeInTheDocument();
    await chooseOption(within(row()).getByRole("combobox", { name: "Style of Roads" }), "Classes");
    expect(within(row()).getByText("Primary road")).toBeInTheDocument();
    await userEvent.click(within(row()).getByRole("button", { name: "Legend" }));
    await waitFor(() => expect(within(row()).queryByText("Primary road")).not.toBeInTheDocument());
    await userEvent.click(within(row()).getByRole("button", { name: "Legend" }));
    expect(await within(row()).findByText("Primary road")).toBeInTheDocument();
    await userEvent.click(within(row()).getByRole("button", { name: "Show Roads" }));
    expect(within(row()).queryByText("Primary road")).not.toBeInTheDocument();
  });

  describe("groups (D-174)", () => {
    const base = { id: "g-base", title: "Base", folded: false };
    /** Top first: Lakes, then the group Base with Roads and Parks. */
    const grouped = (folded = false) =>
      makeMap({
        layers: [
          { ...mapLayer(parks), groupId: base.id },
          { ...mapLayer(roads), groupId: base.id },
          mapLayer(lakes),
        ],
        groups: [{ ...base, folded }],
      });
    const inGroup = (name = "Base") =>
      [
        ...screen.getByRole("list", { name: `Layers in group ${name}, top first`, hidden: true })
          .children,
      ].map((item) => item.getAttribute("aria-label"));
    const press = async (key: "ArrowUp" | "ArrowDown") =>
      userEvent.keyboard(`{Alt>}{${key}}{/Alt}`);

    it("walks a layer in and out of a group with the keyboard, keeping the focus", async () => {
      renderEditor({}, grouped());
      await ready();
      expect(rows()).toEqual(["Lakes", "Group Base"]);
      expect(inGroup()).toEqual(["Roads", "Parks"]);
      const focused = (name: string) =>
        waitFor(() => expect(screen.getByRole("button", { name })).toHaveFocus());
      screen.getByRole("button", { name: "Reorder Lakes" }).focus();
      await press("ArrowDown");
      expect(inGroup()).toEqual(["Lakes", "Roads", "Parks"]);
      expect(screen.getByText("Lakes moved to position 1 of 3 in Base.")).toBeInTheDocument();
      await focused("Reorder Lakes");
      await press("ArrowDown");
      await press("ArrowDown");
      expect(inGroup()).toEqual(["Roads", "Parks", "Lakes"]);
      await press("ArrowDown");
      expect(rows()).toEqual(["Group Base", "Lakes"]);
      expect(screen.getByText("Lakes moved out of Base, to position 2 of 2.")).toBeInTheDocument();
      await waitFor(() => expect(overlaySlugs()).toEqual(["lakes", "parks", "roads"]));
      await fromMenu("Lakes", "Move up");
      expect(inGroup()).toEqual(["Roads", "Parks", "Lakes"]);
      expect(screen.getByRole("listitem", { name: "Lakes" })).toContainElement(
        document.activeElement as HTMLElement,
      );
    });

    it("moves a group as one, and past a folded group", async () => {
      renderEditor({}, grouped());
      await ready();
      screen.getByRole("button", { name: "Reorder group Base" }).focus();
      await press("ArrowUp");
      expect(rows()).toEqual(["Group Base", "Lakes"]);
      expect(screen.getByText("Group Base moved to position 1 of 2.")).toBeInTheDocument();
      expect(await disabledIn("group Base")).toContain("Move up");
      await userEvent.click(screen.getByRole("button", { name: "Fold group Base" }));
      expect(screen.getByRole("button", { name: "Unfold group Base" })).toHaveAttribute(
        "aria-expanded",
        "false",
      );
      expect(screen.queryByRole("button", { name: "Reorder Roads" })).not.toBeInTheDocument();
      await fromMenu("Lakes", "Move up");
      expect(rows()).toEqual(["Lakes", "Group Base"]);
    });

    it("drags a layer onto a heading and out onto another layer", async () => {
      renderEditor({}, grouped());
      await ready();
      const dataTransfer = { setData: vi.fn(), effectAllowed: "", dropEffect: "" };
      const drag = (handle: string, target: string) => {
        const from = screen.getByRole("button", { name: handle });
        fireEvent.pointerDown(from);
        fireEvent.dragStart(from, { dataTransfer });
        const to = screen.getByRole("button", { name: target });
        fireEvent.dragOver(to, { dataTransfer });
        fireEvent.drop(to, { dataTransfer });
      };
      drag("Reorder Lakes", "Reorder group Base");
      expect(rows()).toEqual(["Group Base"]);
      expect(inGroup()).toEqual(["Lakes", "Roads", "Parks"]);
      await fromMenu("Lakes", "Move up");
      drag("Reorder Parks", "Reorder Lakes");
      expect(rows()).toEqual(["Parks", "Lakes", "Group Base"]);
      expect(inGroup()).toEqual(["Roads"]);
    });

    it("makes, names, fills and saves a group, and folds it for visitors", async () => {
      let body: MapSaveBody | undefined;
      renderEditor({
        "PUT /api/maps/m1": (request) => {
          body = request.body as MapSaveBody;
          return { body: { map: makeMap({ revision: 4 }) } };
        },
      });
      await ready();
      await userEvent.click(screen.getByRole("button", { name: "New group" }));
      const title = screen.getByRole("textbox", { name: "Title of group New group" });
      expect(title).toHaveFocus();
      expect(screen.getByText(/Empty groups aren't saved/)).toBeInTheDocument();
      expect(saveButton()).toBeDisabled();
      await userEvent.keyboard("Transport");
      expect(title).toHaveValue("Transport");

      await openLayer("Parks");
      await chooseOption(screen.getByRole("combobox", { name: "Group of Parks" }), "Transport");
      // The group comes to the layer: Parks is still drawn below Roads.
      expect(rows()).toEqual(["Roads", "Group Transport"]);
      expect(inGroup("Transport")).toEqual(["Parks"]);
      await userEvent.click(screen.getByRole("button", { name: "Fold group Transport" }));
      await userEvent.clear(title);
      expect(screen.getByText("Give the group a title.")).toBeInTheDocument();
      expect(saveButton()).toBeDisabled();
      await userEvent.type(title, "Green");
      await userEvent.click(saveButton());
      await screen.findByText("Saved.");
      const [group] = body?.groups ?? [];
      expect(group).toEqual({
        id: expect.stringMatching(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-/),
        title: "Green",
        folded: true,
      });
      expect(body?.layers.map((layer) => [layer.layerId, layer.groupId])).toEqual([
        ["l-parks", group?.id],
        ["l-roads", null],
      ]);
    });

    it("removes a group and keeps its layers where they are", async () => {
      renderEditor({}, grouped());
      await ready();
      await fromMenu("group Base", /Ungroup/);
      expect(rows()).toEqual(["Lakes", "Roads", "Parks"]);
      await waitFor(() =>
        expect(screen.getByRole("button", { name: "Reorder Roads" })).toHaveFocus(),
      );
      await openLayer("Lakes");
      expect(screen.queryByRole("combobox", { name: "Group of Lakes" })).not.toBeInTheDocument();
    });

    it("shows the layers of a folded group on a map that can't be changed", async () => {
      user.canAdminister = false;
      renderEditor({}, { ...grouped(true), visibility: "public", canEdit: false });
      await ready();
      expect(screen.getByRole("listitem", { name: "Roads" })).toBeVisible();
      expect(screen.getByRole("textbox", { name: "Title of group Base" })).toBeDisabled();
    });
  });

  describe("filters (D-175)", () => {
    const named = (value: string) => ({ attr: "name", op: "contains" as const, value });
    const filtered = (filter: MapLayer["filter"], filterProblem: string | null = null) =>
      makeMap({ layers: [mapLayer(parks), { ...mapLayer(roads), filter, filterProblem }] });
    const drawn = () => canvas.props?.layers.find((layer) => layer.slug === "roads")?.filter;

    it("filters a layer, draws it before the save, and says it is no permission", async () => {
      let body: MapSaveBody | undefined;
      renderEditor({
        "PUT /api/maps/m1": (request) => {
          body = request.body as MapSaveBody;
          return { body: { map: { ...filtered(named("A")), revision: 4 } } };
        },
      });
      await ready();
      expect(drawn()).toBeNull();
      await openLayer("Roads");
      await userEvent.click(screen.getByRole("button", { name: "Filter Roads" }));
      const dialog = await screen.findByRole("dialog", { name: "Filter “Roads” on this map" });
      expect(within(dialog).getByText(/This is not a permission/)).toBeInTheDocument();
      await userEvent.click(within(dialog).getByRole("button", { name: "Add filter" }));
      await userEvent.click(await screen.findByRole("menuitem", { name: "name" }));
      const apply = within(dialog).getByRole("button", { name: "Apply" });
      expect(apply).toBeDisabled();
      await userEvent.type(within(dialog).getByRole("textbox", { name: "Filter name" }), "A");
      await userEvent.click(apply);
      expect(
        await screen.findByRole("button", { name: "Filter Roads: 1 condition" }),
      ).toBeInTheDocument();
      const translated = mapFilterExpression(named("A"), roads);
      expect(translated.ok).toBe(true);
      await waitFor(() => expect(drawn()).toEqual(translated.ok && translated.expression));
      await userEvent.click(saveButton());
      await screen.findByText("Saved.");
      expect(body?.layers.map((layer) => layer.filter)).toEqual([null, named("A")]);

      await userEvent.click(screen.getByRole("button", { name: "Remove the filter of Roads" }));
      expect(screen.getByRole("button", { name: "Filter Roads" })).toBeInTheDocument();
      expect(saveButton()).toBeEnabled();
    });

    it("says before the save what a map can't filter by", async () => {
      renderEditor();
      await ready();
      await openLayer("Roads");
      await userEvent.click(screen.getByRole("button", { name: "Filter Roads" }));
      const dialog = await screen.findByRole("dialog", { name: "Filter “Roads” on this map" });
      await userEvent.click(within(dialog).getByRole("button", { name: "Add filter" }));
      await userEvent.click(await screen.findByRole("menuitem", { name: "id" }));
      await userEvent.type(within(dialog).getByRole("textbox", { name: "Filter id" }), "-1");
      expect(within(dialog).getByRole("alert")).toHaveTextContent(/feature id/);
      expect(within(dialog).getByRole("button", { name: "Apply" })).toBeDisabled();
    });

    it("shows why the server refused a filter, until it changes", async () => {
      renderEditor(
        {
          "PUT /api/maps/m1": {
            status: 422,
            body: {
              error: "filter_not_supported",
              message: "x",
              layerId: "l-roads",
              path: "value",
              reason: "The database can't ignore the case of “É”.",
            },
          },
        },
        filtered(named("É")),
      );
      await ready();
      await userEvent.click(screen.getByRole("button", { name: "Show Parks" }));
      await userEvent.click(saveButton());
      await findToast("Roads: The database can't ignore the case of “É”.");
      const row = within(screen.getByRole("listitem", { name: "Roads" }));
      expect(row.getByText("The database can't ignore the case of “É”.")).toBeInTheDocument();
      await openLayer("Roads");
      await userEvent.click(row.getByRole("button", { name: "Remove the filter of Roads" }));
      expect(row.queryByText(/can't ignore/)).not.toBeInTheDocument();
    });

    it("hides a layer whose filter names an attribute that is gone, and says so", async () => {
      renderEditor({}, filtered({ attr: "region", op: "eq", value: "West" }, "“region” is gone."));
      await ready();
      expect(screen.getByText(/The layer no longer has “region”/)).toBeInTheDocument();
      expect(drawn()).toEqual(HIDE_ALL);
    });

    it("shows a filter chips can't say in words", async () => {
      renderEditor({}, filtered({ not: named("A") }));
      await ready();
      await openLayer("Roads");
      await userEvent.click(screen.getByRole("button", { name: "Filter Roads: 1 condition" }));
      const dialog = await screen.findByRole("dialog", { name: "Filter “Roads” on this map" });
      expect(within(dialog).getByText("not (name contains “A”)")).toBeInTheDocument();
      expect(within(dialog).getByRole("button", { name: "Apply" })).toBeDisabled();
      await userEvent.click(within(dialog).getByRole("button", { name: "Start a new filter" }));
      expect(within(dialog).getByText("All rows.")).toBeInTheDocument();
    });

    it("offers none for a raster", async () => {
      renderEditor({}, makeMap({ layers: [mapLayer(dem)] }));
      await ready();
      await openLayer("Elevation");
      expect(screen.queryByRole("button", { name: /^Filter/ })).not.toBeInTheDocument();
    });
  });
});
