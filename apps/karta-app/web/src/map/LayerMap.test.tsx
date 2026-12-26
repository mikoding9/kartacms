import { act, render, screen, waitFor } from "@testing-library/react";
import { SWRConfig } from "swr";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetTokenCounter, stubFetch, tokenRoute } from "../test/utils.tsx";
import { chooseOption } from "../ui/testing.ts";
import { useBasemapChoice } from "./basemapChoice.ts";
import { LayerMap } from "./LayerMap.tsx";
import { resetTileTokenForTests } from "./tileToken.ts";

type Handler = (event: Record<string, unknown>) => void;

const fake = vi.hoisted(() => ({
  maps: [] as unknown[],
  throwOnCreate: false,
  popups: [] as { content: HTMLElement | null }[],
}));

vi.mock("maplibre-gl", () => {
  class FakeMap {
    options: Record<string, unknown>;
    handlers = new Map<string, Handler[]>();
    styleJson: Record<string, unknown> = {};
    canvas = document.createElement("canvas");
    setStyle = vi.fn();
    remove = vi.fn();
    addControl = vi.fn();
    fitBounds = vi.fn();
    jumpTo = vi.fn();
    easeTo = vi.fn();
    getSource = vi.fn();
    addSource = vi.fn();
    addLayer = vi.fn();
    queryRenderedFeatures = vi.fn((): unknown[] => []);
    constructor(options: Record<string, unknown>) {
      if (fake.throwOnCreate) throw new Error("Failed to initialize WebGL");
      this.options = options;
      fake.maps.push(this);
    }
    on(type: string, handler: Handler) {
      this.handlers.set(type, [...(this.handlers.get(type) ?? []), handler]);
      return this;
    }
    fire(type: string, event: Record<string, unknown> = {}) {
      for (const handler of this.handlers.get(type) ?? []) handler(event);
    }
    getStyle() {
      return this.styleJson;
    }
    getCenter() {
      return {
        lng: 10,
        lat: 20,
      };
    }
    getZoom() {
      return 7;
    }
    getBearing() {
      return 0;
    }
    getPitch() {
      return 0;
    }
    getCanvas() {
      return this.canvas;
    }
  }
  class Control {}
  class Popup {
    content: HTMLElement | null = null;
    closing: (() => void)[] = [];
    on(_type: string, listener: () => void) {
      this.closing.push(listener);
      return this;
    }
    getLngLat() {
      return { lng: 0, lat: 0 };
    }
    constructor() {
      fake.popups.push(this);
    }
    setLngLat() {
      return this;
    }
    setDOMContent(node: HTMLElement) {
      this.content = node;
      return this;
    }
    addTo() {
      return this;
    }
    remove() {
      for (const listener of this.closing) listener();
    }
  }
  return {
    Map: FakeMap,
    setWorkerUrl: vi.fn(),
    addProtocol: vi.fn(),
    NavigationControl: Control,
    ScaleControl: Control,
    AttributionControl: Control,
    Popup,
  };
});

interface FakeMapT {
  options: {
    style: string;
    transformRequest: (url: string, type: string) => unknown;
  };
  styleJson: Record<string, unknown>;
  setStyle: ReturnType<typeof vi.fn>;
  remove: ReturnType<typeof vi.fn>;
  fitBounds: ReturnType<typeof vi.fn>;
  jumpTo: ReturnType<typeof vi.fn>;
  getSource: ReturnType<typeof vi.fn>;
  addSource: ReturnType<typeof vi.fn>;
  addLayer: ReturnType<typeof vi.fn>;
  queryRenderedFeatures: ReturnType<typeof vi.fn>;
  canvas: HTMLCanvasElement;
  fire: (type: string, event?: Record<string, unknown>) => void;
}

const BASEMAPS = [
  {
    id: "bm-default",
    name: "OpenFreeMap",
    type: "vector_style",
    url: "https://tiles.openfreemap.org/styles/liberty",
    attribution: null,
    isDefault: true,
  },
  {
    id: "bm-osm",
    name: "OSM raster",
    type: "raster_tiles",
    url: "https://tile.openstreetmap.org/{z}/{x}/{y}.png",
    attribution: null,
    isDefault: false,
  },
];

let fetchMock: ReturnType<typeof stubFetch>["fetchMock"];
const origin = window.location.origin;

function renderMap(slug = "roads") {
  return render(
    <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
      <LayerMap slug={slug} />
    </SWRConfig>,
  );
}

async function createdMap(): Promise<FakeMapT> {
  await waitFor(() => expect(fake.maps.length).toBeGreaterThan(0));
  return fake.maps[fake.maps.length - 1] as FakeMapT;
}

function loadStyle(map: FakeMapT, style: Record<string, unknown> = {}) {
  map.styleJson = style;
  act(() => map.fire("style.load"));
}

const tokenCalls = () =>
  fetchMock.mock.calls.filter(([url]) => String(url).endsWith("/api/tile-tokens")).length;

beforeEach(() => {
  fake.maps.length = 0;
  fake.popups.length = 0;
  fake.throwOnCreate = false;
  resetTileTokenForTests();
  resetTokenCounter();
  sessionStorage.clear();
  useBasemapChoice.setState({ choice: null });
  ({ fetchMock } = stubFetch({
    "POST /api/tile-tokens": tokenRoute(),
    "GET /api/basemaps": () => ({ body: { basemaps: BASEMAPS } }),
  }));
});

afterEach(() => {
  resetTileTokenForTests();
  vi.unstubAllGlobals();
});

describe("LayerMap", () => {
  it("creates the map after the token exchange with the layer's style URL", async () => {
    renderMap();
    expect(screen.getByRole("region", { name: "Map preview of roads" })).toBeInTheDocument();
    expect(screen.getByRole("status", { name: "Loading map" })).toBeInTheDocument();
    const map = await createdMap();
    expect(tokenCalls()).toBe(1);
    expect(map.options.style).toBe("/pub/layers/roads/style.json");

    // The token goes to kartaCMS's own /ogc and /pub, never to the basemap host.
    expect(
      map.options.transformRequest(
        `${origin}/ogc/collections/roads/tiles/WebMercatorQuad/1/2/3`,
        "Tile",
      ),
    ).toMatchObject({ headers: { Authorization: "Bearer token-1" } });
    expect(
      map.options.transformRequest("https://tiles.openfreemap.org/styles/liberty", "Style"),
    ).toBeUndefined();

    loadStyle(map, { sources: { "karta:roads": { type: "vector", bounds: [1, 2, 3, 4] } } });
    expect(map.fitBounds).toHaveBeenCalledWith(
      [1, 2, 3, 4],
      expect.objectContaining({ animate: false }),
    );
    expect(screen.queryByRole("status", { name: "Loading map" })).not.toBeInTheDocument();
  });

  it("reloads the style with the picked basemap and keeps the camera", async () => {
    renderMap();
    const map = await createdMap();
    loadStyle(map);
    const select = await screen.findByRole("combobox", { name: "Basemap" });
    await waitFor(() => expect(select).toHaveTextContent("OpenFreeMap (default)"));

    await chooseOption(select, "No basemap");
    expect(map.setStyle).toHaveBeenLastCalledWith("/pub/layers/roads/style.json?basemap=none", {
      diff: false,
    });
    expect(useBasemapChoice.getState().choice).toBe("none");
    loadStyle(map);
    expect(map.jumpTo).toHaveBeenLastCalledWith(
      expect.objectContaining({ center: [10, 20], zoom: 7 }),
    );

    await chooseOption(select, "OSM raster");
    expect(map.setStyle).toHaveBeenLastCalledWith("/pub/layers/roads/style.json?basemap=bm-osm", {
      diff: false,
    });
    await chooseOption(select, "OpenFreeMap (default)");
    expect(map.setStyle).toHaveBeenLastCalledWith("/pub/layers/roads/style.json", { diff: false });
  });

  it("loads a new layer's style when the slug changes, fitting to it", async () => {
    const view = renderMap("roads");
    const map = await createdMap();
    loadStyle(map);
    view.rerender(
      <SWRConfig value={{ provider: () => new Map() }}>
        <LayerMap slug="rivers" />
      </SWRConfig>,
    );
    expect(map.setStyle).toHaveBeenLastCalledWith("/pub/layers/rivers/style.json", { diff: false });
    expect(fake.maps).toHaveLength(1);
    loadStyle(map, { sources: { "karta:rivers": { type: "vector", bounds: [5, 6, 7, 8] } } });
    expect(map.fitBounds).toHaveBeenLastCalledWith([5, 6, 7, 8], expect.anything());
  });

  it("shows a notice when the basemap is unavailable", async () => {
    renderMap();
    const map = await createdMap();
    loadStyle(map, { metadata: { "karta:basemapStatus": "unavailable" } });
    expect(screen.getByText("Basemap unavailable — showing the layer only")).toBeInTheDocument();
  });

  it("says the layer is not found on a 404 style response", async () => {
    renderMap();
    const map = await createdMap();
    act(() =>
      map.fire("error", {
        error: { status: 404, url: `${origin}/pub/layers/roads/style.json`, message: "Not Found" },
      }),
    );
    expect(await screen.findByText("Layer not found or not visible to you")).toBeInTheDocument();
  });

  it("renews the token and retries the style once on 401", async () => {
    renderMap();
    const map = await createdMap();
    const unauthorized = {
      error: { status: 401, url: `${origin}/pub/layers/roads/style.json`, message: "Unauthorized" },
    };
    act(() => map.fire("error", unauthorized));
    await waitFor(() =>
      expect(map.setStyle).toHaveBeenCalledWith("/pub/layers/roads/style.json", { diff: false }),
    );
    expect(tokenCalls()).toBe(2);

    act(() => map.fire("error", unauthorized));
    expect(await screen.findByText("Map access was refused")).toBeInTheDocument();
    expect(map.setStyle).toHaveBeenCalledTimes(1);
  });

  it("renews the token and reloads the layer's tiles on a tile 401", async () => {
    renderMap();
    const map = await createdMap();
    loadStyle(map);
    const source = {
      tiles: [`${origin}/ogc/collections/roads/tiles/WebMercatorQuad/{z}/{y}/{x}`],
      setTiles: vi.fn(),
    };
    map.getSource.mockReturnValue(source);
    act(() => map.fire("error", { sourceId: "karta:roads", error: { status: 401 } }));
    await waitFor(() => expect(source.setTiles).toHaveBeenCalledWith(source.tiles));
    expect(tokenCalls()).toBe(2);

    // Basemap errors are not the layer's problem.
    act(() => map.fire("error", { sourceId: "openmaptiles", error: { status: 401 } }));
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("shows feature properties in a popup on click", async () => {
    renderMap();
    const map = await createdMap();
    loadStyle(map);
    map.queryRenderedFeatures.mockReturnValue([
      {
        id: 7,
        source: "karta:roads",
        layer: { id: "karta:roads:line" },
        properties: { name: "Main <b>St</b>" },
      },
    ]);
    act(() => map.fire("mousemove", { point: { x: 1, y: 1 } }));
    expect(map.canvas.style.cursor).toBe("pointer");
    act(() => map.fire("click", { point: { x: 1, y: 1 }, lngLat: { lng: 0, lat: 0 } }));
    const content = fake.popups.at(-1)?.content;
    expect(content?.textContent).toContain("Feature 7");
    expect(content?.textContent).toContain("Main <b>St</b>");
    expect(content?.querySelector("b")).toBeNull();
  });

  describe("photos and files (D-186)", () => {
    const style = {
      metadata: {
        "karta:layers": [
          {
            layerId: "l1",
            slug: "roads",
            styleLayerIds: ["karta:roads:line"],
            attachments: { data: "d1", idAttribute: "code" },
          },
        ],
      },
    };
    const answer = { body: { attachments: [{ id: "a1", kind: "image", status: "ready" }] } };
    const click = (map: FakeMapT) => {
      map.queryRenderedFeatures.mockReturnValue([
        { id: 7, source: "karta:roads", properties: { code: "A 1" } },
      ]);
      act(() => map.fire("click", { point: { x: 1, y: 1 }, lngLat: { lng: 0, lat: 0 } }));
      return fake.popups.at(-1)?.content;
    };
    const asked = (calls: { url: string }[]) =>
      calls.map((call) => call.url).filter((url) => url.includes("attachments"));

    it("asks as the signed-in person", async () => {
      const { calls } = stubFetch({
        "POST /api/tile-tokens": tokenRoute(),
        "GET /api/basemaps": { body: { basemaps: BASEMAPS } },
        "GET /api/layers/l1/items/A%201/attachments": answer,
      });
      renderMap();
      const map = await createdMap();
      loadStyle(map, style);
      const content = click(map);
      await waitFor(() => expect(content?.querySelector("button")).toBeTruthy());
      expect(asked(calls)).toEqual(["/api/layers/l1/items/A%201/attachments?data=d1"]);
    });

    it("asks with the other token where there is one (View as a team)", async () => {
      const { calls, fetchMock: mock } = stubFetch({
        "GET /api/basemaps": { body: { basemaps: BASEMAPS } },
        "GET /pub/layers/roads/items/A%201/attachments": answer,
      });
      const tokenSource = { get: async () => "team", current: () => "team", clear: () => {} };
      render(
        <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
          <LayerMap slug="roads" tokenSource={tokenSource} />
        </SWRConfig>,
      );
      const map = await createdMap();
      loadStyle(map, style);
      const content = click(map);
      await waitFor(() => expect(content?.querySelector("button")).toBeTruthy());
      expect(asked(calls)).toEqual(["/pub/layers/roads/items/A%201/attachments?data=d1"]);
      const init = mock.mock.calls.find(([url]) => String(url).startsWith("/pub/layers"))?.[1];
      expect(init).toMatchObject({
        credentials: "omit",
        headers: { Authorization: "Bearer team" },
      });
    });

    it("asks for nothing where the layer has none", async () => {
      const { calls } = stubFetch({
        "POST /api/tile-tokens": tokenRoute(),
        "GET /api/basemaps": { body: { basemaps: BASEMAPS } },
      });
      renderMap();
      const map = await createdMap();
      loadStyle(map);
      expect(click(map)?.querySelector(".karta-popup-attachments")).toBeNull();
      expect(asked(calls)).toEqual([]);
    });
  });

  it("shows the popup with the layer's field settings (D-158)", async () => {
    render(
      <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
        <LayerMap
          slug="roads"
          popupTitle="name"
          fields={[
            { name: "width", kind: "number", label: "Width", format: { suffix: " m" } },
            { name: "name", kind: "text", popup: false },
          ]}
        />
      </SWRConfig>,
    );
    const map = await createdMap();
    loadStyle(map);
    map.queryRenderedFeatures.mockReturnValue([
      { id: 7, source: "karta:roads", properties: { name: "Main St", width: 4 } },
    ]);
    act(() => map.fire("click", { point: { x: 1, y: 1 }, lngLat: { lng: 0, lat: 0 } }));
    const content = fake.popups.at(-1)?.content;
    expect(content?.querySelector(".karta-popup-title")?.textContent).toBe("Main St");
    expect(content?.querySelector(".karta-popup-note")?.textContent).toBe("Feature 7");
    expect(content?.querySelector("dl")?.textContent).toBe("Width4 m");
  });

  it("explains when WebGL is unavailable", async () => {
    fake.throwOnCreate = true;
    renderMap();
    expect(
      await screen.findByText("This browser cannot show maps (WebGL unavailable)"),
    ).toBeInTheDocument();
  });

  it("shows an error when the token cannot be obtained", async () => {
    stubFetch({
      "POST /api/tile-tokens": () => ({
        status: 500,
        body: { error: "internal", message: "Boom" },
      }),
      "GET /api/basemaps": () => ({ body: { basemaps: BASEMAPS } }),
    });
    renderMap();
    expect(await screen.findByText("Map access could not be obtained")).toBeInTheDocument();
    expect(fake.maps).toHaveLength(0);
  });

  it("outlines and zooms to a highlighted box, and draws it again after a style load", async () => {
    const box: [number, number, number, number] = [10, 20, 11, 21];
    const view = render(
      <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
        <LayerMap slug="roads" highlight={null} />
      </SWRConfig>,
    );
    const map = await createdMap();
    loadStyle(map);
    expect(map.addSource).not.toHaveBeenCalled();

    view.rerender(
      <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
        <LayerMap slug="roads" highlight={box} />
      </SWRConfig>,
    );
    expect(map.addSource).toHaveBeenCalledWith(
      "karta-highlight",
      expect.objectContaining({
        type: "geojson",
        data: expect.objectContaining({
          features: [
            expect.objectContaining({ geometry: expect.objectContaining({ type: "Polygon" }) }),
          ],
        }),
      }),
    );
    expect(map.addLayer).toHaveBeenCalledTimes(3);
    expect(map.fitBounds).toHaveBeenLastCalledWith(box, expect.objectContaining({ maxZoom: 17 }));

    // A style load drops added sources: the outline is added again, without moving the camera.
    map.addSource.mockClear();
    map.fitBounds.mockClear();
    loadStyle(map);
    expect(map.addSource).toHaveBeenCalledTimes(1);
    expect(map.fitBounds).not.toHaveBeenCalled();
  });

  it("draws the row's geometry once it arrives, without moving the camera again", async () => {
    const box: [number, number, number, number] = [10, 20, 11, 21];
    const line = {
      type: "LineString" as const,
      coordinates: [
        [10, 20],
        [11, 21],
      ],
    };
    const wrap = (highlight: unknown) => (
      <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
        <LayerMap slug="roads" highlight={highlight as never} />
      </SWRConfig>
    );
    const view = render(wrap({ bbox: box, geometry: null }));
    const map = await createdMap();
    loadStyle(map);
    expect(map.fitBounds).toHaveBeenLastCalledWith(box, expect.objectContaining({ maxZoom: 17 }));
    const setData = vi.fn();
    map.getSource.mockImplementation((id: string) =>
      id === "karta-highlight" ? { setData } : undefined,
    );
    map.fitBounds.mockClear();

    view.rerender(wrap({ bbox: box, geometry: line }));
    expect(setData).toHaveBeenLastCalledWith({
      type: "FeatureCollection",
      features: [{ type: "Feature", properties: {}, geometry: line }],
    });
    expect(map.fitBounds).not.toHaveBeenCalled();
  });

  it("reloads the layer's tiles when tilesVersion changes", async () => {
    const wrap = (tilesVersion: number) => (
      <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
        <LayerMap slug="roads" tilesVersion={tilesVersion} />
      </SWRConfig>
    );
    const view = render(wrap(0));
    const map = await createdMap();
    loadStyle(map);
    const source = {
      tiles: [`${origin}/ogc/collections/roads/tiles/{z}/{y}/{x}`],
      setTiles: vi.fn(),
    };
    map.getSource.mockReturnValue(source);
    expect(source.setTiles).not.toHaveBeenCalled();
    view.rerender(wrap(1));
    expect(source.setTiles).toHaveBeenCalledWith(source.tiles);
  });

  it("hands the map over, and opens no popup and locks the basemap while editing", async () => {
    const onMapReady = vi.fn();
    render(
      <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
        <LayerMap slug="roads" editing onMapReady={onMapReady} />
      </SWRConfig>,
    );
    const map = await createdMap();
    loadStyle(map);
    expect(onMapReady).toHaveBeenCalledWith(map);
    map.queryRenderedFeatures.mockReturnValue([
      { id: 7, source: "karta:roads", properties: { name: "Main St" } },
    ]);
    act(() => map.fire("click", { point: { x: 1, y: 1 }, lngLat: { lng: 0, lat: 0 } }));
    expect(fake.popups).toHaveLength(0);
    expect(await screen.findByRole("combobox")).toBeDisabled();
  });

  it("removes the map on unmount", async () => {
    const view = renderMap();
    const map = await createdMap();
    view.unmount();
    expect(map.remove).toHaveBeenCalled();
  });
});
