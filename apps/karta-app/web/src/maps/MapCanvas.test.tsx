import { act, render, screen, waitFor } from "@testing-library/react";
import { createRef } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Style } from "../api/types.ts";
import { resetTileTokenForTests } from "../map/tileToken.ts";
import { resetTokenCounter, stubFetch, tokenRoute } from "../test/utils.tsx";
import { MapCanvas, type MapCanvasController } from "./MapCanvas.tsx";
import type { OverlayLayerInput } from "./overlay.ts";

type Handler = (event: Record<string, unknown>) => void;

const fake = vi.hoisted(() => ({ maps: [] as unknown[] }));

const captureMap = vi.hoisted(() => vi.fn(async () => new Blob(["shot"])));
vi.mock("../map/thumbnail.ts", () => ({ captureMap }));

vi.mock("maplibre-gl", () => {
  class FakeMap {
    options: Record<string, unknown>;
    handlers = new Map<string, Handler[]>();
    style: { layers: { id: string }[]; sources: Record<string, unknown>; metadata?: unknown } = {
      layers: [],
      sources: {},
    };
    setStyle = vi.fn();
    remove = vi.fn();
    addControl = vi.fn();
    fitBounds = vi.fn();
    jumpTo = vi.fn();
    getSource = vi.fn();
    addLayer = vi.fn((layer: { id: string }) => {
      this.style.layers.push(layer);
    });
    removeLayer = vi.fn((id: string) => {
      this.style.layers = this.style.layers.filter((layer) => layer.id !== id);
    });
    addSource = vi.fn((id: string, source: unknown) => {
      this.style.sources[id] = source;
    });
    triggerRepaint = vi.fn();
    setMaxPitch = vi.fn();
    setProjection = vi.fn();
    setSky = vi.fn();
    setLight = vi.fn();
    setTerrain = vi.fn();
    getTerrain = vi.fn(() => null);
    removeSource = vi.fn((id: string) => {
      delete this.style.sources[id];
    });
    constructor(options: Record<string, unknown>) {
      this.options = options;
      fake.maps.push(this);
    }
    on(type: string, handler: Handler) {
      this.handlers.set(type, [...(this.handlers.get(type) ?? []), handler]);
      return this;
    }
    off(type: string, handler: Handler) {
      this.handlers.set(
        type,
        (this.handlers.get(type) ?? []).filter((item) => item !== handler),
      );
      return this;
    }
    fire(type: string, event: Record<string, unknown> = {}) {
      for (const handler of this.handlers.get(type) ?? []) handler(event);
    }
    getStyle() {
      return structuredClone(this.style);
    }
    getCenter() {
      return { lng: 13.404954, lat: 52.520008 };
    }
    getZoom() {
      return 11.987;
    }
    getBearing() {
      return 12.34;
    }
    getPitch() {
      return 0;
    }
  }
  class Control {}
  return {
    Map: FakeMap,
    setWorkerUrl: vi.fn(),
    addProtocol: vi.fn(),
    NavigationControl: Control,
    ScaleControl: Control,
    AttributionControl: Control,
  };
});

interface FakeMapT {
  options: { style: string };
  style: { layers: { id: string }[]; sources: Record<string, unknown>; metadata?: unknown };
  setStyle: ReturnType<typeof vi.fn>;
  setProjection: ReturnType<typeof vi.fn>;
  jumpTo: ReturnType<typeof vi.fn>;
  fitBounds: ReturnType<typeof vi.fn>;
  addSource: ReturnType<typeof vi.fn>;
  triggerRepaint: ReturnType<typeof vi.fn>;
  fire: (type: string, event?: Record<string, unknown>) => void;
}

const tiles = (slug: string) => ({
  type: "vector",
  tiles: [`http://localhost/ogc/collections/${slug}/tiles/WebMercatorQuad/{z}/{y}/{x}`],
});

const styles = (layerId: string, type: string): Style[] => [
  {
    id: `s-${layerId}`,
    layerId,
    name: "Default",
    spec: { layers: [{ id: "a", type }] },
    isDefault: true,
    usedBy: 0,
    createdAt: "",
    updatedAt: "",
  },
];

let fetchMock: ReturnType<typeof stubFetch>["fetchMock"];

beforeEach(() => {
  fake.maps.length = 0;
  resetTileTokenForTests();
  resetTokenCounter();
  ({ fetchMock } = stubFetch({
    "POST /api/tile-tokens": tokenRoute(),
    "GET /pub/layers/lakes/style.json": {
      body: {
        version: 8,
        sources: { "karta:lakes": tiles("lakes") },
        layers: [
          { id: "karta:lakes:fill", type: "fill", source: "karta:lakes", "source-layer": "lakes" },
        ],
      },
    },
  }));
});
afterEach(() => {
  resetTileTokenForTests();
  vi.unstubAllGlobals();
});

async function createdMap(): Promise<FakeMapT> {
  await waitFor(() => expect(fake.maps.length).toBe(1));
  return fake.maps[0] as FakeMapT;
}

function loadSaved(map: FakeMapT) {
  map.style = {
    layers: [{ id: "background" }, { id: "karta:parks:a" }],
    sources: { basemap: { type: "vector" }, "karta:parks": tiles("parks") },
  };
  act(() => map.fire("style.load"));
}

const ids = (map: FakeMapT) => map.style.layers.map((layer) => layer.id);

describe("MapCanvas", () => {
  it("loads the map's style and redraws the draft's layers over it", async () => {
    const layers: OverlayLayerInput[] = [
      {
        slug: "parks",
        styleId: null,
        visible: false,
        opacity: 0.5,
        filter: null,
        styles: styles("p", "fill"),
      },
    ];
    render(
      <MapCanvas styleUrl="/pub/maps/city/style.json?plain=true" title="City" layers={layers} />,
    );
    const map = await createdMap();
    expect(map.options.style).toBe("/pub/maps/city/style.json?plain=true");
    loadSaved(map);
    await waitFor(() =>
      expect(map.style.layers).toContainEqual(
        expect.objectContaining({
          id: "karta:parks:a",
          layout: { visibility: "none" },
          paint: { "fill-opacity": 0.5 },
        }),
      ),
    );
    expect(ids(map)).toEqual(["background", "karta:parks:a"]);
    // The source did not change, so it was kept.
    expect(map.addSource).not.toHaveBeenCalled();
  });

  it("tells the basemap's own layers once its style is there", async () => {
    const onBasemapLayers = vi.fn();
    render(
      <MapCanvas
        styleUrl="/pub/maps/city/style.json?plain=true"
        title="City"
        layers={[]}
        onBasemapLayers={onBasemapLayers}
      />,
    );
    loadSaved(await createdMap());
    expect(onBasemapLayers).toHaveBeenLastCalledWith([{ id: "background" }]);
  });

  it("takes a new layer's source from its own style document", async () => {
    const layers: OverlayLayerInput[] = [
      {
        slug: "parks",
        styleId: null,
        visible: true,
        opacity: 1,
        filter: null,
        styles: styles("p", "fill"),
      },
      {
        slug: "lakes",
        styleId: null,
        visible: true,
        opacity: 1,
        filter: null,
        styles: styles("l", "line"),
      },
    ];
    render(
      <MapCanvas styleUrl="/pub/maps/city/style.json?plain=true" title="City" layers={layers} />,
    );
    const map = await createdMap();
    loadSaved(map);
    await waitFor(() => expect(ids(map)).toEqual(["background", "karta:parks:a", "karta:lakes:a"]));
    expect(map.addSource).toHaveBeenCalledWith("karta:lakes", tiles("lakes"));
    const docCall = fetchMock.mock.calls.find(([url]) => String(url).includes("/pub/layers/"));
    expect(docCall?.[0]).toBe("/pub/layers/lakes/style.json?basemap=none");
    expect(docCall?.[1]).toMatchObject({ headers: { Authorization: "Bearer token-1" } });
  });

  it("reloads the style for another basemap and keeps the camera", async () => {
    const layers: OverlayLayerInput[] = [];
    const { rerender } = render(
      <MapCanvas styleUrl="/pub/maps/city/style.json?plain=true" title="City" layers={layers} />,
    );
    const map = await createdMap();
    loadSaved(map);
    expect(map.setProjection).toHaveBeenCalledTimes(1);
    // The scene changes with it, as Discard does: not before the new style is there.
    rerender(
      <MapCanvas
        styleUrl="/pub/maps/city/style.json?plain=true&basemap=none"
        title="City"
        layers={layers}
        scene={{ globe: true }}
      />,
    );
    expect(map.setProjection).toHaveBeenCalledTimes(1);
    expect(map.setStyle).toHaveBeenCalledWith("/pub/maps/city/style.json?plain=true&basemap=none", {
      diff: false,
    });
    loadSaved(map);
    expect(map.jumpTo).toHaveBeenCalledWith(
      expect.objectContaining({ center: [13.404954, 52.520008], zoom: 11.987 }),
    );
    expect(map.setProjection).toHaveBeenLastCalledWith({ type: "globe" });
    // No layers in the draft: the saved ones are taken away.
    await waitFor(() => expect(ids(map)).toEqual(["background"]));
  });

  it("gives the current view rounded, and fits extents", async () => {
    const controllerRef = createRef<MapCanvasController | null>() as {
      current: MapCanvasController | null;
    };
    render(
      <MapCanvas
        styleUrl="/pub/maps/city/style.json?plain=true"
        title="City"
        layers={[]}
        controllerRef={controllerRef}
      />,
    );
    const map = await createdMap();
    expect(controllerRef.current?.getView()).toBeNull();
    loadSaved(map);
    expect(controllerRef.current?.getView()).toEqual({
      center: [13.404954, 52.520008],
      zoom: 11.99,
      bearing: 12.3,
      pitch: 0,
    });
    controllerRef.current?.fitExtent([0, 0, 10, 10]);
    expect(map.fitBounds).toHaveBeenCalledWith([0, 0, 10, 10], expect.any(Object));
  });

  describe("captureSettled", () => {
    const parks = (loaded: boolean): OverlayLayerInput => ({
      slug: "parks",
      styleId: null,
      visible: true,
      opacity: 1,
      filter: null,
      styles: loaded ? styles("p", "fill") : null,
    });
    const URL = "/pub/maps/city/style.json?plain=true";

    async function open(layers: OverlayLayerInput[]) {
      captureMap.mockClear();
      const controllerRef = { current: null as MapCanvasController | null };
      const canvas = (next: OverlayLayerInput[], url = URL) => (
        <MapCanvas styleUrl={url} title="City" layers={next} controllerRef={controllerRef} />
      );
      const { rerender } = render(canvas(layers));
      const map = await createdMap();
      loadSaved(map);
      return {
        map,
        show: (next: OverlayLayerInput[], url?: string) => rerender(canvas(next, url)),
        capture: (signal = new AbortController().signal) =>
          (controllerRef.current as MapCanvasController).captureSettled(signal),
      };
    }
    /** The overlay is on the map: a frame was asked for after it. */
    const drawn = async (map: FakeMapT) => {
      map.triggerRepaint.mockClear();
      await waitFor(() => expect(map.triggerRepaint).toHaveBeenCalled());
    };

    it("waits for the styles and the overlay of the present layers, then for idle", async () => {
      const { map, show, capture } = await open([parks(true)]);
      await waitFor(() => expect(map.style.layers).toHaveLength(2));
      // A restore: a layer's styles are still on their way while the old tiles are all there.
      show([parks(false)]);
      const shot = capture();
      act(() => map.fire("idle"));
      expect(captureMap).not.toHaveBeenCalled();
      show([parks(true)]);
      act(() => map.fire("idle"));
      expect(captureMap).not.toHaveBeenCalled();
      await drawn(map);
      expect(captureMap).not.toHaveBeenCalled();
      act(() => map.fire("idle"));
      expect(await shot).toBeInstanceOf(Blob);
      act(() => map.fire("idle"));
      expect(captureMap).toHaveBeenCalledTimes(1);
    });

    it("waits for another basemap's style, and for the layers over it", async () => {
      const { map, show, capture } = await open([parks(true)]);
      await waitFor(() => expect(map.style.layers).toHaveLength(2));
      show([parks(true)], `${URL}&basemap=none`);
      const shot = capture();
      // Longer than an overlay takes: the style has not come yet.
      await act(() => new Promise((resolve) => setTimeout(resolve, 200)));
      act(() => map.fire("idle"));
      expect(captureMap).not.toHaveBeenCalled();
      loadSaved(map);
      act(() => map.fire("idle"));
      expect(captureMap).not.toHaveBeenCalled();
      await drawn(map);
      act(() => map.fire("idle"));
      await shot;
      expect(captureMap).toHaveBeenCalledTimes(1);
    });

    it("takes none once it is called off", async () => {
      const { map, capture } = await open([]);
      const waiting = new AbortController();
      const shot = capture(waiting.signal);
      const refused = expect(shot).rejects.toThrow();
      waiting.abort();
      await refused;
      await act(() => new Promise((resolve) => setTimeout(resolve, 200)));
      act(() => map.fire("idle"));
      expect(captureMap).not.toHaveBeenCalled();
    });
  });

  it("says when the map cannot be found", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      render(<MapCanvas styleUrl="/pub/maps/gone/style.json" title="Gone" layers={[]} />);
      const map = await createdMap();
      const notFound = { error: { status: 404, url: "/pub/maps/gone/style.json" } };
      act(() => map.fire("error", notFound));
      // A first 404 retries once, a moment later (a new map may not be in the catalog yet).
      await act(() => vi.advanceTimersByTimeAsync(1_000));
      expect(map.setStyle).toHaveBeenCalledWith("/pub/maps/gone/style.json", { diff: false });
      act(() => map.fire("error", notFound));
      expect(await screen.findByText("Map not found or not visible to you")).toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });
});
