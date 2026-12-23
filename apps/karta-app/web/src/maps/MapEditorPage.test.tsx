import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Basemap, KartaMap, MapSaveBody, Style } from "../api/types.ts";
import { findToast, makeLayer, renderAt, type StubRoutes, stubFetch } from "../test/utils.tsx";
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
  props: null as null | { styleUrl: string; layers: OverlayLayerInput[] },
  fitExtent: (() => {}) as (extent: number[]) => void,
  capture: undefined as undefined | (() => Promise<Blob>),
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
      };
    }
    return <div data-testid="canvas">{props.styleUrl}</div>;
  },
}));

const { MapEditorPage } = await import("./MapEditorPage.tsx");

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
  },
  {
    id: "bm-dark",
    name: "Dark",
    type: "vector_style",
    url: "https://tiles.openfreemap.org/styles/dark",
    attribution: null,
    isDefault: false,
  },
];

const mapLayer = (layer: typeof parks) => ({
  layerId: layer.id,
  styleId: null,
  visible: true,
  opacity: 1,
  closed: false,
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
    canMakePublic: true,
    canEditWithoutClosed: false,
    view: null,
    revision: 3,
    owner: null,
    // Bottom first: parks is drawn below roads.
    layers: [mapLayer(parks), mapLayer(roads)],
    createdAt: "2026-12-01T10:00:00Z",
    updatedAt: "2026-12-20T10:00:00Z",
    ...overrides,
  };
}

beforeEach(() => {
  user.canAdminister = true;
  canvas.props = null;
  canvas.capture = undefined;
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function renderEditor(routes: StubRoutes = {}, map = makeMap()) {
  const styleRoutes = Object.fromEntries(
    Object.entries(STYLES).map(([id, styles]) => [
      `GET /api/layers/${id}/styles`,
      { body: { styles } },
    ]),
  );
  const stub = stubFetch({
    "GET /api/maps/m1": { body: { map } },
    "GET /api/layers": { body: { layers: [parks, roads, lakes, dem] } },
    "GET /api/basemaps": { body: { basemaps: BASEMAPS } },
    ...styleRoutes,
    ...routes,
  });
  const rendered = renderAt("/maps/m1", <MapEditorPage id="m1" />);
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

const saveButton = () => screen.getByRole("button", { name: "Save" });

describe("MapEditorPage", () => {
  it("shows the layers top first and draws them bottom first", async () => {
    renderEditor();
    await ready();
    expect(rows()).toEqual(["Roads", "Parks"]);
    expect(overlaySlugs()).toEqual(["parks", "roads"]);
    expect(canvas.props?.styleUrl).toBe("/pub/maps/city/style.json");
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
    await userEvent.click(screen.getByRole("button", { name: "Move Parks up" }));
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
    expect(screen.getByRole("button", { name: "Move Roads up" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Move Parks down" })).toBeDisabled();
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

    const percent = screen.getByLabelText("Opacity of Parks in percent");
    await userEvent.clear(percent);
    await userEvent.type(percent, "40");
    expect(screen.getByLabelText("Opacity of Parks")).toHaveValue("40");

    const select = screen.getByRole("combobox", { name: "Style of Roads" });
    expect(select).toHaveTextContent("Default (Grey)");
    await chooseOption(select, "Bold");

    await waitFor(() =>
      expect(canvas.props?.layers).toEqual([
        expect.objectContaining({ slug: "parks", opacity: 0.4, visible: true, styleId: null }),
        expect.objectContaining({ slug: "roads", visible: false, styleId: "s-roads-2" }),
      ]),
    );
  });

  it("re-requests the style for another basemap", async () => {
    renderEditor();
    await ready();
    const select = screen.getByRole("combobox", { name: "Basemap" });
    expect(select).toHaveTextContent("Instance default (Liberty)");
    await chooseOption(select, "None");
    expect(canvas.props?.styleUrl).toBe("/pub/maps/city/style.json?basemap=none");
    await chooseOption(select, "Dark");
    expect(canvas.props?.styleUrl).toBe("/pub/maps/city/style.json?basemap=bm-dark");
    await chooseOption(select, "Instance default (Liberty)");
    expect(canvas.props?.styleUrl).toBe("/pub/maps/city/style.json");
  });

  it("uses the current view and fits to the layers", async () => {
    const fit = vi.fn();
    canvas.fitExtent = fit;
    renderEditor({}, makeMap({ view: { center: [1, 2], zoom: 3, bearing: 0, pitch: 0 } }));
    await ready();
    await userEvent.click(screen.getByRole("button", { name: "Use current view" }));
    expect(screen.getByTestId("map-view")).toHaveTextContent("52.5200, 13.4000 · zoom 11.5");
    expect(screen.getByText(/^Saved:/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Fit to layers" }));
    expect(screen.getByTestId("map-view")).toHaveTextContent("Fits the layers");
    expect(fit).toHaveBeenCalledWith([0, 0, 20, 20]);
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
    await userEvent.click(screen.getByRole("button", { name: "Move Parks up" }));
    await userEvent.click(screen.getByRole("button", { name: "Use current view" }));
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
      view: { center: [13.4, 52.52], zoom: 11.5, bearing: 0, pitch: 0 },
      layers: [
        { layerId: "l-roads", styleId: null, visible: true, opacity: 1 },
        { layerId: "l-parks", styleId: null, visible: true, opacity: 1 },
      ],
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
    await chooseOption(screen.getByRole("combobox", { name: "Style of Roads" }), "Bold");
    await userEvent.click(saveButton());
    const dialog = await screen.findByRole("alertdialog", {
      name: "Something on this map was deleted",
    });
    expect(within(dialog).getByText(/was deleted meanwhile/)).toBeInTheDocument();
    expect(within(dialog).getByRole("button", { name: "Reload" })).toBeInTheDocument();
  });

  it("asks before leaving with unsaved changes", async () => {
    // The guard compares links with the browser's address, which the memory router does not set.
    window.history.replaceState(null, "", "/maps/m1");
    const { current } = renderEditor();
    await ready();
    await userEvent.click(screen.getByRole("button", { name: "Remove Parks" }));
    expect(rows()).toEqual(["Roads"]);
    await userEvent.click(screen.getByRole("link", { name: "Maps" }));
    const dialog = await screen.findByRole("alertdialog", { name: "Leave without saving?" });
    expect(within(dialog).getByText(/The map has unsaved changes/)).toBeInTheDocument();
    expect(current()).toBe("/maps/m1");
    await userEvent.click(within(dialog).getByRole("button", { name: "Leave" }));
    expect(current()).toBe("/maps");
    window.history.replaceState(null, "", "/");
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
    expect(screen.getByRole("textbox", { name: "Title" })).toBeDisabled();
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
      expect(calls.some((call) => call.path === `/api/layers/${parks.id}/styles`)).toBe(false);

      await userEvent.click(screen.getByRole("button", { name: "Remove a layer you can't see" }));
      expect(screen.getByText("Visitors no longer see “Roads”; remove it to save.")).toBeVisible();
      expect(saveButton()).toBeDisabled();
      expect(canvas.capture).not.toHaveBeenCalled();

      await userEvent.click(screen.getByRole("button", { name: "Remove Roads" }));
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
    renderEditor({
      "GET /api/layers/l-roads/styles": {
        body: { styles: [style("s-roads", "l-roads", "Grey", true), classes] },
      },
    });
    await ready();
    const row = () => screen.getByRole("listitem", { name: "Roads" });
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
});
