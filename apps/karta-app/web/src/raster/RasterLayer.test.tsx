import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DemEncoding, Layer, LayerBuilds, Style, StyleSpec } from "../api/types.ts";
import { LayerDetailPage, type LayerTab } from "../layers/LayerDetailPage.tsx";
import { LayersPage } from "../layers/LayersPage.tsx";
import { makeLayer, renderAt, type StubRoutes, stubFetch, UNMANAGED } from "../test/utils.tsx";
import { chooseOption } from "../ui/testing.ts";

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

const mapProps = vi.hoisted(() => ({
  encoding: undefined as DemEncoding | undefined,
  preview: null as unknown[] | null,
}));
vi.mock("../map/LayerMap.tsx", () => ({
  LayerMap: ({
    slug,
    valueEncoding,
    previewLayers,
  }: {
    slug: string;
    valueEncoding?: DemEncoding;
    previewLayers?: unknown[] | null;
  }) => {
    mapProps.encoding = valueEncoding;
    mapProps.preview = previewLayers ?? null;
    return <div data-testid="layer-map">map {slug}</div>;
  },
}));

beforeEach(() => {
  user.canAdminister = true;
  mapProps.encoding = undefined;
  mapProps.preview = null;
});
afterEach(() => vi.unstubAllGlobals());

const SCALE = 3000 / (2 ** 24 - 2);
const ENCODING = { scale: SCALE, offset: -SCALE };

const band = (index: number, type: string) => ({
  index,
  type,
  nodata: -9999,
  min: 0,
  max: 3000,
  mean: 900,
  colorInterpretation: "Gray",
  hasColorTable: false,
});

const dem: Layer = makeLayer({
  id: "22222222-2222-4222-8222-222222222222",
  slug: "elevation",
  title: "Elevation",
  kind: "raster",
  sourceType: "upload",
  sourceSchema: null,
  sourceTable: null,
  geometryColumn: null,
  geometryType: null,
  srid: null,
  primaryKey: null,
  attributes: [],
  mode: "published",
  currentBuildId: "b2",
  uploadId: "up9",
  canDownloadOriginal: true,
  minZoom: 8,
  maxZoom: 14,
  raster: {
    inspection: {
      driver: "GTiff",
      width: 4000,
      height: 3000,
      bands: [band(1, "Float32"), band(2, "Float32"), band(3, "Float32")],
      crs: "EPSG:32748",
      resolution: [30, -30],
      extent4326: [106.5, -7, 107.5, -6],
    },
    settings: { kind: "data", band: 1, elevation: true },
    proposed: { kind: "data", band: 1, elevation: true },
    statistics: { min: 0, max: 3000 },
  },
  build: {
    id: "b1",
    tileEncoding: "dem",
    encoding: ENCODING,
    minZoom: 0,
    maxZoom: 14,
    sizes: { cog: 4 * 1024 ** 2, tiles: 2 * 1024 ** 2 },
  },
});
const PATH = `/api/layers/${dem.id}`;

const BUILDS: LayerBuilds = {
  builds: [
    {
      id: "b2",
      format: "cog",
      size: 4 * 1024 ** 2,
      tilesSize: 2 * 1024 ** 2,
      minZoom: 8,
      maxZoom: 14,
      bounds: [106.5, -7, 107.5, -6],
      jobId: "j2",
      createdAt: "2026-12-20T10:00:00Z",
      supersededAt: null,
    },
  ],
  currentBuildId: "b2",
  activeJob: null,
};

function renderLayer(layer: Layer = dem, routes: StubRoutes = {}, tab: LayerTab = "overview") {
  const stub = stubFetch({
    [`GET /api/layers/${layer.id}`]: { body: { layer } },
    [`GET /api/layers/${layer.id}/builds`]: { body: BUILDS },
    [`GET /api/layers/${layer.id}/maps`]: { body: { maps: [], otherMaps: 0, otherOpening: 0 } },
    "GET /api/uploads/up9": { body: { upload: { filename: "dem.tif" }, jobs: [], layers: [] } },
    ...routes,
  });
  const rendered = renderAt(`/layers/${layer.id}`, <LayerDetailPage id={layer.id} tab={tab} />);
  return { ...stub, ...rendered };
}

describe("Raster layer page", () => {
  it("has Overview, Styles and Permissions, with Raster and kind badges", async () => {
    renderLayer();
    expect(await screen.findByRole("heading", { name: "Elevation" })).toBeInTheDocument();
    const tabs = within(screen.getByRole("navigation", { name: "Layer sections" }));
    expect(tabs.getAllByRole("link").map((link) => link.textContent)).toEqual([
      "Overview",
      "Styles",
      "Permissions",
    ]);
    const badges = within(
      screen.getByRole("heading", { name: "Elevation" }).nextElementSibling as HTMLElement,
    );
    expect(badges.getByText("Raster")).toBeInTheDocument();
    expect(badges.getByText("Data")).toBeInTheDocument();
    expect(screen.queryByText("Published")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Rebuild|Refresh/ })).not.toBeInTheDocument();
  });

  it("shows the raster, its settings, files and builds", async () => {
    renderLayer();
    const raster = within(await screen.findByRole("region", { name: "Raster" }));
    expect(raster.getByText("4,000 × 3,000 pixels")).toBeInTheDocument();
    expect(raster.getByText("EPSG:32748")).toBeInTheDocument();
    expect(raster.getByText("30 × 30")).toBeInTheDocument();
    expect(raster.getAllByText("Float32")).toHaveLength(3);
    expect(raster.getAllByText("-9,999")).toHaveLength(3);

    const processing = within(screen.getByRole("region", { name: "Processing" }));
    expect(processing.getByText("Data, band 1, elevation")).toBeInTheDocument();
    expect(processing.getByText("4 MB")).toBeInTheDocument();
    expect(processing.getByText("2 MB")).toBeInTheDocument();
    expect(processing.getByRole("link", { name: "Download COG" })).toHaveAttribute(
      "href",
      `${PATH}/cog/download`,
    );
    expect(processing.getByRole("link", { name: "Download original file" })).toHaveAttribute(
      "href",
      `${PATH}/upload/download`,
    );
    expect(await screen.findByRole("region", { name: "Build history" })).toHaveTextContent(
      "COG 4 MB, tiles 2 MB",
    );
    // Data rasters are served on /pub (D-105).
    expect(
      within(screen.getByRole("region", { name: "Links" })).getByLabelText("TileJSON"),
    ).toHaveValue(`${window.location.origin}/pub/layers/elevation/tilejson.json`);
    // The overview map reads values.
    await screen.findByTestId("layer-map");
    expect(mapProps.encoding).toEqual(ENCODING);
  });

  it("gives others the COG download only, when they may export", async () => {
    user.canAdminister = false;
    renderLayer({ ...dem, ...UNMANAGED, canDownloadOriginal: false, canExport: true });
    const processing = within(await screen.findByRole("region", { name: "Processing" }));
    expect(processing.getByRole("link", { name: "Download COG" })).toBeInTheDocument();
    expect(processing.queryByRole("link", { name: "Download original file" })).toBeNull();
    expect(processing.queryByRole("button", { name: "Reprocess" })).toBeNull();
    const tabs = within(screen.getByRole("navigation", { name: "Layer sections" }));
    expect(tabs.getAllByRole("link").map((link) => link.textContent)).toEqual([
      "Overview",
      "Styles",
    ]);
  });

  it("offers only the COG in the Export dialog", async () => {
    renderLayer();
    await userEvent.click(await screen.findByRole("button", { name: "Export" }));
    const dialog = within(await screen.findByRole("dialog"));
    expect(
      dialog.getByRole("radio", { name: /Cloud-Optimized GeoTIFF \(Web Mercator\)/ }),
    ).toBeChecked();
    expect(dialog.getAllByRole("radio")).toHaveLength(1);
    expect(dialog.queryByText("GeoPackage")).toBeNull();
    expect(dialog.getByRole("link", { name: "Download" })).toHaveAttribute(
      "href",
      `${PATH}/cog/download`,
    );
  });
});

describe("Reprocess", () => {
  it("validates the settings and sends them", async () => {
    const job = {
      id: "j3",
      type: "raster_build",
      status: "queued",
      progress: 0,
      layerId: dem.id,
      uploadId: "up9",
      canDownloadOriginal: true,
      result: null,
      error: null,
      attempts: 0,
      createdAt: "2026-12-21T10:00:00Z",
      startedAt: null,
      finishedAt: null,
      createdBy: { id: "u1", name: "Ada" },
    };
    const { calls } = renderLayer(dem, {
      [`POST ${PATH}/reprocess`]: { status: 202, body: { job } },
    });
    await userEvent.click(await screen.findByRole("button", { name: "Reprocess" }));
    const dialog = within(await screen.findByRole("dialog"));
    expect(dialog.getByText("Proposed: Data, band 1, elevation")).toBeInTheDocument();
    expect(dialog.getByRole("radio", { name: /^Data/ })).toBeChecked();

    await userEvent.click(dialog.getByRole("radio", { name: /^Multiband/ }));
    await chooseOption(dialog.getByLabelText("Red"), "3 Gray (Float32)");
    await chooseOption(dialog.getByLabelText("Blue"), "1 Gray (Float32)");
    await chooseOption(dialog.getByLabelText("Stretch"), "Min to max");
    await userEvent.type(dialog.getByLabelText("Nodata value"), "abc");
    await userEvent.click(dialog.getByRole("button", { name: "Reprocess" }));
    expect(dialog.getByText("Enter a number, or leave it empty.")).toBeInTheDocument();
    expect(calls.some((call) => call.method === "POST")).toBe(false);

    await userEvent.clear(dialog.getByLabelText("Nodata value"));
    await userEvent.type(dialog.getByLabelText("Nodata value"), "0");
    await userEvent.click(dialog.getByRole("button", { name: "Reprocess" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(calls.find((call) => call.method === "POST")?.body).toEqual({
      settings: { kind: "multiband", bands: [3, 2, 1], stretch: "minmax", nodata: 0 },
    });
    // The started job is shown.
    expect(await screen.findByRole("link", { name: "Open the job" })).toHaveAttribute(
      "href",
      "/jobs/j3",
    );
  });

  it("reprocesses as categories, which clears elevation", async () => {
    const { calls } = renderLayer(dem, {
      [`POST ${PATH}/reprocess`]: { status: 202, body: { job: { id: "j4" } } },
    });
    await userEvent.click(await screen.findByRole("button", { name: "Reprocess" }));
    const dialog = within(await screen.findByRole("dialog"));
    const elevation = dialog.getByRole("checkbox", { name: /^Elevation/ });
    const categories = dialog.getByRole("checkbox", { name: /^Categories/ });
    expect(elevation).toBeChecked();
    await userEvent.click(categories);
    expect(categories).toBeChecked();
    expect(elevation).not.toBeChecked();
    await userEvent.click(dialog.getByRole("button", { name: "Reprocess" }));
    await waitFor(() => expect(calls.some((call) => call.method === "POST")).toBe(true));
    expect(calls.find((call) => call.method === "POST")?.body).toEqual({
      settings: { kind: "data", band: 1, elevation: false, categorical: true },
    });
  });

  it("says when processing is already running", async () => {
    renderLayer(dem, {
      [`POST ${PATH}/reprocess`]: {
        status: 409,
        body: { error: "build_active", message: "A build is running." },
      },
    });
    await userEvent.click(await screen.findByRole("button", { name: "Reprocess" }));
    const dialog = within(await screen.findByRole("dialog"));
    await userEvent.click(dialog.getByRole("button", { name: "Reprocess" }));
    expect(await dialog.findByText(/already being processed/)).toBeInTheDocument();
  });
});

describe("Data raster style editor", () => {
  const STYLE: Style = {
    id: "s-dem",
    layerId: dem.id,
    name: "Default",
    spec: {
      layers: [
        {
          id: "relief",
          type: "color-relief",
          paint: {
            "color-relief-color": [
              "interpolate",
              ["linear"],
              ["elevation"],
              -SCALE,
              "rgba(0,0,0,0)",
              0,
              "#440154",
              3000,
              "#fde725",
            ],
            "color-relief-opacity": 1,
          },
        },
      ],
    },
    isDefault: true,
    usedBy: 0,
    createdAt: "",
    updatedAt: "",
  };

  function renderEditor() {
    return renderLayer(
      dem,
      {
        [`GET ${PATH}/styles`]: { body: { styles: [STYLE] } },
        [`PATCH ${PATH}/styles/s-dem`]: ({ body }) => ({
          body: { style: { ...STYLE, spec: (body as { spec: StyleSpec }).spec } },
        }),
      },
      "styles",
    );
  }

  it("edits stops, classes, nodata and hillshade, and saves them", async () => {
    const { calls } = renderEditor();
    expect(await screen.findByLabelText("Value of stop 1")).toHaveValue("0");
    expect(screen.getByLabelText("Value of stop 2")).toHaveValue("3000");
    expect(screen.getByRole("checkbox", { name: "Nodata transparent" })).toBeChecked();
    expect(screen.getByRole("img", { name: "Legend from 0 to 3,000" })).toBeInTheDocument();

    // A preset replaces the stops.
    await chooseOption(screen.getByLabelText("Ramp"), "Greys");
    expect(screen.getAllByLabelText(/^Value of stop/)).toHaveLength(5);
    expect(screen.getByLabelText("Value of stop 2")).toHaveValue("750");

    // Classes, an edited value, a removed stop.
    await userEvent.click(screen.getByRole("radio", { name: "Classes" }));
    expect(screen.getByLabelText("Value of stop 2")).toHaveValue("750");
    const value = screen.getByLabelText("Value of stop 2");
    await userEvent.clear(value);
    await userEvent.type(value, "1000{Enter}");
    await userEvent.click(screen.getByRole("button", { name: "Remove stop 5" }));
    await userEvent.click(screen.getByRole("button", { name: "Add stop" }));

    // Hillshade.
    await userEvent.click(screen.getByRole("checkbox", { name: "Hillshade" }));
    fireEvent.change(screen.getByRole("slider", { name: "Light from" }), {
      target: { value: "90" },
    });
    fireEvent.change(screen.getByRole("slider", { name: "Exaggeration" }), {
      target: { value: "0.8" },
    });

    await userEvent.click(screen.getByRole("button", { name: "Save style" }));
    await waitFor(() => expect(calls.some((c) => c.method === "PATCH")).toBe(true));
    const sent = (calls.find((c) => c.method === "PATCH")?.body as { spec: StyleSpec } | undefined)
      ?.spec as StyleSpec;
    expect(sent.layers.map((layer) => layer.type)).toEqual(["color-relief", "hillshade"]);
    const color = (sent.layers[0]?.paint as Record<string, unknown> | undefined)?.[
      "color-relief-color"
    ] as unknown[];
    expect(color.slice(0, 5)).toEqual([
      "interpolate",
      ["linear"],
      ["elevation"],
      -SCALE,
      "rgba(0,0,0,0)",
    ]);
    expect(sent.metadata?.["karta:editor"]).toEqual({
      type: "relief",
      mode: "classes",
      nodataTransparent: true,
      stops: [
        { value: 0, color: "#000000" },
        { value: 1000, color: "#525252" },
        { value: 1500, color: "#969696" },
        { value: 2250, color: "#d9d9d9" },
        { value: 3000, color: "#d9d9d9" },
      ],
    });
    expect(sent.layers[1]?.paint).toEqual({
      "hillshade-exaggeration": 0.8,
      "hillshade-illumination-direction": 90,
    });
    expect(mapProps.encoding).toEqual(ENCODING);
  });

  it("turns nodata transparency off", async () => {
    const { calls } = renderEditor();
    await userEvent.click(await screen.findByRole("checkbox", { name: "Nodata transparent" }));
    await userEvent.click(screen.getByRole("button", { name: "Save style" }));
    await waitFor(() => expect(calls.some((c) => c.method === "PATCH")).toBe(true));
    const sent = (calls.find((c) => c.method === "PATCH")?.body as { spec: StyleSpec } | undefined)
      ?.spec as StyleSpec;
    expect(
      (sent.layers[0]?.paint as Record<string, unknown> | undefined)?.["color-relief-color"],
    ).toEqual(["interpolate", ["linear"], ["elevation"], 0, "#440154", 3000, "#fde725"]);
  });
});

describe("Layers list", () => {
  it("shows a raster's kind", async () => {
    stubFetch({
      "GET /api/layers": {
        body: {
          layers: [
            dem,
            {
              ...dem,
              id: "33333333-3333-4333-8333-333333333333",
              title: "Photo",
              raster: { ...dem.raster, settings: { kind: "imagery" } },
            },
          ],
        },
      },
    });
    renderAt("/layers", <LayersPage />);
    expect(await screen.findByText("Raster · Data")).toBeInTheDocument();
    expect(screen.getByText("Raster · Imagery")).toBeInTheDocument();
    expect(screen.queryByText("Published")).not.toBeInTheDocument();
  });
});
