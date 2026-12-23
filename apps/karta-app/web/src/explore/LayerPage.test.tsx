import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { renderAt, stubFetch } from "../test/utils.tsx";
import type { CatalogueLayerPage } from "./api.ts";

const fake = vi.hoisted(() => ({
  maps: [] as Array<{ options: Record<string, unknown>; fire: (type: string) => void }>,
  style: { layers: [], metadata: {} } as Record<string, unknown>,
}));

vi.mock("maplibre-gl", () => {
  class FakeMap {
    options: Record<string, unknown>;
    addControl = vi.fn();
    remove = vi.fn();
    handlers = new Map<string, () => void>();
    getImage = vi.fn();
    off = vi.fn();
    getStyle = () => fake.style;
    on(type: string, handler: () => void) {
      this.handlers.set(type, handler);
    }
    fire(type: string) {
      this.handlers.get(type)?.();
    }
    constructor(options: Record<string, unknown>) {
      this.options = options;
      fake.maps.push(this);
    }
  }
  class Control {}
  return {
    Map: FakeMap,
    setWorkerUrl: vi.fn(),
    addProtocol: vi.fn(),
    NavigationControl: Control,
    AttributionControl: Control,
  };
});

const { ExploreRoutes } = await import("./ExploreApp.tsx");

const ORIGIN = "https://maps.example.org";

function page(overrides: Partial<CatalogueLayerPage["layer"]> = {}): CatalogueLayerPage {
  return {
    layer: {
      slug: "parks",
      title: "City parks",
      description: "Every park in the city.",
      keywords: ["green", "leisure"],
      contact: "gis@example.org",
      attribution: "© Springfield",
      licence: "CC BY 4.0",
      kind: "vector",
      geometryType: "MultiPolygon",
      sourceType: "postgis_table",
      extent: [13.1, 52.3, 13.7, 52.7],
      minZoom: 0,
      maxZoom: 14,
      updatedAt: "2026-12-20T10:00:00Z",
      thumbnailUrl: null,
      attributes: [
        { name: "id", type: "integer", label: null, description: null },
        { name: "name", type: "text", label: null, description: null },
      ],
      ...overrides,
    },
    links: [
      { rel: "style", href: `${ORIGIN}/pub/layers/parks/style.json`, title: "Style (MapLibre)" },
      {
        rel: "ogc-collection",
        href: `${ORIGIN}/ogc/collections/parks`,
        title: "OGC API collection",
      },
      {
        rel: "ogc-tiles",
        href: `${ORIGIN}/ogc/collections/parks/tiles/WebMercatorQuad/{z}/{y}/{x}`,
        title: "OGC API Tiles",
      },
    ],
    maps: [{ slug: "city", title: "City map", url: "/m/city" }],
  };
}

beforeEach(() => {
  fake.maps.length = 0;
  vi.stubGlobal("scrollTo", vi.fn());
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("/explore/layers/:slug", () => {
  it("shows the layer with its metadata, maps and attributes", async () => {
    stubFetch({ "GET /pub/catalogue/layers/parks": { body: page() } });
    renderAt("/explore/layers/parks", <ExploreRoutes />);

    expect(
      await screen.findByRole("heading", { level: 1, name: "City parks" }),
    ).toBeInTheDocument();
    expect(screen.getByText("Every park in the city.")).toBeInTheDocument();
    expect(document.title).toBe("City parks");

    const details = screen.getByRole("region", { name: "Layer details" });
    expect(within(details).getByText("gis@example.org")).toBeInTheDocument();
    expect(within(details).getByText("© Springfield")).toBeInTheDocument();
    expect(within(details).getByText("CC BY 4.0")).toBeInTheDocument();
    expect(within(details).getByText("0 to 14")).toBeInTheDocument();
    expect(within(details).getByText("Polygons")).toBeInTheDocument();
    expect(within(details).getByRole("link", { name: "City map" })).toHaveAttribute(
      "href",
      "/m/city",
    );

    expect(screen.getByRole("link", { name: "green" })).toHaveAttribute(
      "href",
      "/explore?keyword=green",
    );
    expect(screen.getByRole("columnheader", { name: "Name" })).toBeInTheDocument();
    expect(screen.getByRole("cell", { name: "name" })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "All maps and layers" })).toHaveAttribute(
      "href",
      "/explore",
    );
  });

  it("shows an attribute's label and description with its column name (D-158)", async () => {
    const attributes = [
      { name: "area_ha", type: "numeric", label: "Area", description: "Measured in 2025." },
      { name: "id", type: "integer", label: null, description: null },
    ];
    stubFetch({ "GET /pub/catalogue/layers/parks": { body: page({ attributes }) } });
    renderAt("/explore/layers/parks", <ExploreRoutes />);
    const row = (await screen.findByText("Area")).closest("tr") as HTMLElement;
    expect(within(row).getByText("area_ha")).toBeInTheDocument();
    expect(within(row).getByText("Measured in 2025.")).toBeInTheDocument();
    expect(within(row).getByText("numeric")).toBeInTheDocument();
    expect(screen.getByRole("cell", { name: "id" })).toBeInTheDocument();
  });

  it("previews the layer's style, fitted to its extent", async () => {
    stubFetch({ "GET /pub/catalogue/layers/parks": { body: page() } });
    renderAt("/explore/layers/parks", <ExploreRoutes />);
    await screen.findByRole("heading", { level: 1, name: "City parks" });
    await waitFor(() => expect(fake.maps).toHaveLength(1));
    expect(fake.maps[0]?.options.style).toBe(`${ORIGIN}/pub/layers/parks/style.json`);
    expect(fake.maps[0]?.options.bounds).toEqual([
      [13.1, 52.3],
      [13.7, 52.7],
    ]);
  });

  it("shows the legend of the drawn style (D-160)", async () => {
    stubFetch({ "GET /pub/catalogue/layers/parks": { body: page() } });
    fake.style = {
      layers: [
        {
          id: "karta:parks:fill",
          type: "fill",
          paint: { "fill-color": ["match", ["get", "kind"], "a", "#00ff00", "#999999"] },
        },
      ],
      metadata: {
        "karta:layers": [
          {
            slug: "parks",
            styleLayerIds: ["karta:parks:fill"],
            fields: [{ name: "kind", kind: "text", label: "Kind of park" }],
            legend: { labels: { "value:a": "Playground" } },
          },
        ],
      },
    };
    renderAt("/explore/layers/parks", <ExploreRoutes />);
    await waitFor(() => expect(fake.maps).toHaveLength(1));
    expect(screen.queryByRole("heading", { name: "Legend" })).not.toBeInTheDocument();
    act(() => fake.maps[0]?.fire("style.load"));
    expect(screen.getByRole("heading", { name: "Legend" })).toBeInTheDocument();
    expect(screen.getByText("Kind of park")).toBeInTheDocument();
    expect(screen.getByText("Playground")).toBeInTheDocument();
    expect(screen.getByText("Other")).toBeInTheDocument();
  });

  it("does not keep the legend of the layer before (D-160)", async () => {
    fake.style = {
      layers: [{ id: "karta:parks:fill", type: "fill", paint: { "fill-color": "#00ff00" } }],
      metadata: { "karta:layers": [{ slug: "parks", styleLayerIds: ["karta:parks:fill"] }] },
    };
    const onLegend = vi.fn();
    const { PreviewMap } = await import("./PreviewMap.tsx");
    const at = (slug: string) => (
      <PreviewMap
        styleUrl={`/pub/layers/${slug}/style.json`}
        extent={null}
        title=""
        onLegend={onLegend}
      />
    );
    const { rerender, unmount } = render(at("parks"));
    fake.maps[0]?.fire("style.load");
    expect(onLegend).toHaveBeenLastCalledWith(
      expect.objectContaining({ blocks: [expect.anything()] }),
      fake.maps[0],
    );
    rerender(at("lakes"));
    expect(onLegend).toHaveBeenLastCalledWith(null, null);
    unmount();
  });

  it("offers the links, the QGIS steps and MapLibre code under Use this layer", async () => {
    const user = userEvent.setup();
    // After setup, which installs its own clipboard.
    const writeText = vi.spyOn(navigator.clipboard, "writeText");
    stubFetch({ "GET /pub/catalogue/layers/parks": { body: page() } });
    renderAt("/explore/layers/parks", <ExploreRoutes />);
    await screen.findByRole("heading", { level: 1, name: "City parks" });

    expect(screen.getByRole("textbox", { name: "OGC API collection" })).toHaveValue(
      `${ORIGIN}/ogc/collections/parks`,
    );
    await user.click(screen.getByRole("button", { name: "Copy OGC API collection" }));
    expect(writeText).toHaveBeenCalledWith(`${ORIGIN}/ogc/collections/parks`);
    expect(
      within(screen.getByRole("button", { name: "Copy OGC API collection" })).getByText("Copied"),
    ).toBeInTheDocument();

    await user.click(screen.getByRole("tab", { name: "QGIS" }));
    const qgis = screen.getByRole("tabpanel");
    expect(within(qgis).getByText(/right-click Vector Tiles/)).toBeInTheDocument();
    expect(within(qgis).getByRole("textbox", { name: "tile URL" })).toHaveValue(
      `${ORIGIN}/ogc/collections/parks/tiles/WebMercatorQuad/{z}/{y}/{x}`,
    );
    await user.click(within(qgis).getByRole("button", { name: "Copy style URL" }));
    expect(writeText).toHaveBeenLastCalledWith(`${ORIGIN}/pub/layers/parks/style.json`);

    await user.click(screen.getByRole("tab", { name: "MapLibre" }));
    const code = screen.getByRole("tabpanel");
    expect(within(code).getByText(/new maplibregl\.Map/)).toHaveTextContent(
      `style: "${ORIGIN}/pub/layers/parks/style.json"`,
    );
    await user.click(within(code).getByRole("button", { name: "Copy MapLibre code" }));
    expect(writeText).toHaveBeenLastCalledWith(expect.stringContaining("bounds: ["));
  });

  it("leads back to the last search in this tab", async () => {
    sessionStorage.setItem("karta.explore.search", "q=park&type=layer");
    stubFetch({ "GET /pub/catalogue/layers/parks": { body: page() } });
    renderAt("/explore/layers/parks", <ExploreRoutes />);
    const crumbs = await screen.findByRole("navigation", { name: "Breadcrumb" });
    expect(within(crumbs).getByRole("link", { name: "All maps and layers" })).toHaveAttribute(
      "href",
      "/explore?q=park&type=layer",
    );
    expect(within(crumbs).getByText("City parks")).toHaveAttribute("aria-current", "page");
    sessionStorage.clear();
  });

  it("leaves out what a raster layer does not have", async () => {
    stubFetch({
      "GET /pub/catalogue/layers/parks": {
        body: { ...page({ kind: "raster", geometryType: null, attributes: [] }), maps: [] },
      },
    });
    renderAt("/explore/layers/parks", <ExploreRoutes />);
    await screen.findByRole("heading", { level: 1, name: "City parks" });
    expect(screen.queryByRole("heading", { name: "Attributes" })).not.toBeInTheDocument();
    expect(screen.getAllByText("Raster layer").length).toBeGreaterThan(0);
    expect(screen.getByText("No public map uses this layer yet.")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("tab", { name: "QGIS" }));
    expect(screen.getByText(/right-click XYZ Tiles/)).toBeInTheDocument();
  });

  it("says when the layer is not available", async () => {
    stubFetch({
      "GET /pub/catalogue/layers/secret": {
        status: 404,
        body: { error: "layer_not_found", message: "No layer." },
      },
    });
    renderAt("/explore/layers/secret", <ExploreRoutes />);
    expect(
      await screen.findByRole("heading", { name: "This layer is not available." }),
    ).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "See all maps and layers" })).toHaveAttribute(
      "href",
      "/explore",
    );
  });

  it("says when the catalogue is off", async () => {
    stubFetch({
      "GET /pub/catalogue/layers/parks": {
        status: 404,
        body: { error: "catalogue_off", message: "Off." },
      },
    });
    renderAt("/explore/layers/parks", <ExploreRoutes />);
    expect(
      await screen.findByRole("heading", { name: "This catalogue is not available." }),
    ).toBeInTheDocument();
  });

  it("opens a layer from its card", async () => {
    const user = userEvent.setup();
    stubFetch({
      "GET /pub/catalogue": {
        body: {
          title: "Explore",
          intro: null,
          total: 1,
          keywords: [],
          items: [
            {
              type: "layer",
              slug: "parks",
              title: "City parks",
              description: null,
              keywords: [],
              updatedAt: "2026-12-20T10:00:00Z",
              thumbnailUrl: null,
              url: "/explore/layers/parks",
              layer: { kind: "vector", geometryType: "Polygon", sourceType: "upload" },
            },
          ],
        },
      },
      "GET /pub/catalogue/layers/parks": { body: page() },
    });
    const { current } = renderAt("/explore", <ExploreRoutes />);
    await user.click(await screen.findByRole("link", { name: "City parks" }));
    expect(current()).toBe("/explore/layers/parks");
    expect(await screen.findByText("Every park in the city.")).toBeInTheDocument();
  });
});
