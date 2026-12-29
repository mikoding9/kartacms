import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

type Handler = (event: Record<string, unknown>) => void;

const fake = vi.hoisted(() => ({ maps: [] as unknown[], popups: [] as unknown[] }));

vi.mock("maplibre-gl", () => {
  class FakeMap {
    options: Record<string, unknown>;
    handlers = new Map<string, Handler[]>();
    setLayoutProperty = vi.fn();
    setStyle = vi.fn();
    setFilter = vi.fn();
    getBounds = () => ({
      getWest: () => 13,
      getSouth: () => 52,
      getEast: () => 14,
      getNorth: () => 53,
    });
    queryRenderedFeatures = vi.fn((): unknown[] => []);
    getProjection = vi.fn(() => ({ type: "mercator" }));
    getLayersOrder = vi.fn((): string[] => []);
    easeTo = vi.fn();
    fitBounds = vi.fn();
    addControl = vi.fn();
    remove = vi.fn();
    getSource = vi.fn();
    addSource = vi.fn();
    addLayer = vi.fn();
    flyTo = vi.fn();
    getZoom = vi.fn(() => 10);
    jumpTo = vi.fn();
    setMinZoom = vi.fn();
    setMaxPitch = vi.fn();
    getTerrain = vi.fn(() => null);
    setMaxZoom = vi.fn();
    setMaxBounds = vi.fn();
    getImage = vi.fn((): unknown => undefined);
    canvas = document.createElement("canvas");
    getCanvas() {
      return this.canvas;
    }
    container = document.createElement("div");
    getCanvasContainer() {
      return this.container;
    }
    constructor(options: Record<string, unknown>) {
      this.options = options;
      fake.maps.push(this);
    }
    off = vi.fn();
    once(type: string, handler: Handler) {
      return this.on(type, handler);
    }
    on(type: string, handler: Handler) {
      this.handlers.set(type, [...(this.handlers.get(type) ?? []), handler]);
      return this;
    }
    fire(type: string, event: Record<string, unknown> = {}) {
      for (const handler of this.handlers.get(type) ?? []) handler(event);
    }
    getLayer(id: string) {
      const style = this.options.style as { layers: { id: string }[] };
      return style.layers.find((layer) => layer.id === id);
    }
    getStyle() {
      return this.options.style;
    }
  }
  class FakePopup {
    options: unknown;
    content: HTMLElement | null = null;
    removed = false;
    closing: (() => void)[] = [];
    on(_type: string, listener: () => void) {
      this.closing.push(listener);
      return this;
    }
    getLngLat() {
      return { lng: 0, lat: 0 };
    }
    constructor(options: unknown) {
      this.options = options;
      fake.popups.push(this);
    }
    setLngLat() {
      return this;
    }
    isOpen = () => false;
    setText(text: string) {
      this.text = text;
      return this;
    }
    text = "";
    setDOMContent(content: HTMLElement) {
      this.content = content;
      return this;
    }
    addTo() {
      return this;
    }
    remove() {
      this.removed = true;
      for (const listener of this.closing) listener();
      return this;
    }
  }
  class Control {}
  return {
    Map: FakeMap,
    Popup: FakePopup,
    setWorkerUrl: vi.fn(),
    addProtocol: vi.fn(),
    NavigationControl: Control,
    AttributionControl: Control,
  };
});

const downloadPng = vi.hoisted(() => vi.fn(async (..._args: unknown[]) => {}));
vi.mock("./exportPng.ts", async (original) => ({
  ...(await original<typeof import("./exportPng.ts")>()),
  downloadPng,
}));

const { ViewerApp } = await import("./ViewerApp.tsx");

interface FakeMapT {
  options: {
    style: unknown;
    transformRequest: (
      url: string,
    ) => { url: string; headers?: Record<string, string> } | undefined;
  };
  setLayoutProperty: ReturnType<typeof vi.fn>;
  setStyle: ReturnType<typeof vi.fn>;
  setFilter: ReturnType<typeof vi.fn>;
  queryRenderedFeatures: ReturnType<typeof vi.fn>;
  easeTo: ReturnType<typeof vi.fn>;
  fitBounds: ReturnType<typeof vi.fn>;
  flyTo: ReturnType<typeof vi.fn>;
  addLayer: ReturnType<typeof vi.fn>;
  jumpTo: ReturnType<typeof vi.fn>;
  getSource: ReturnType<typeof vi.fn>;
  setMinZoom: ReturnType<typeof vi.fn>;
  setMaxZoom: ReturnType<typeof vi.fn>;
  setMaxBounds: ReturnType<typeof vi.fn>;
  canvas: HTMLCanvasElement;
  container: HTMLDivElement;
  fire: (type: string, event?: Record<string, unknown>) => void;
}
interface FakePopupT {
  options: unknown;
  text: string;
  content: HTMLElement | null;
  removed: boolean;
}

const KEY = `karta_abcdefgh23_${"B".repeat(43)}`;

const STYLE = {
  version: 8,
  name: "City parks",
  center: [13.4, 52.5],
  zoom: 11,
  sources: {
    "karta:parks": { type: "vector", tiles: ["http://localhost:3000/ogc/x"] },
  },
  layers: [
    { id: "background", type: "background" },
    { id: "karta:parks:fill", type: "fill", source: "karta:parks" },
    { id: "karta:parks:line", type: "line", source: "karta:parks" },
    { id: "karta:roads:a", type: "line", source: "karta:roads" },
  ],
  metadata: {
    "karta:mapSlug": "city",
    "karta:description": "Every park in the city.",
    "karta:visibility": "private",
    "karta:layers": [
      {
        layerId: "l-parks",
        slug: "parks",
        title: "Parks",
        styleLayerIds: ["karta:parks:fill", "karta:parks:line"],
        visible: true,
        opacity: 1,
      },
      {
        layerId: "l-roads",
        slug: "roads",
        title: "Roads",
        styleLayerIds: ["karta:roads:a"],
        visible: false,
        opacity: 1,
      },
    ],
  },
};

type Reply = { status: number; body?: unknown };
type Route = Reply | ((call: Call) => Reply);
interface Call {
  url: string;
  method: string;
  headers: Record<string, string>;
  credentials: RequestCredentials | undefined;
}

function fakeFetch(routes: Record<string, Route>) {
  const calls: Call[] = [];
  const fn = vi.fn(async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const call: Call = {
      url: String(input),
      method: init.method ?? "GET",
      headers: Object.fromEntries(new Headers(init.headers)),
      credentials: init.credentials,
    };
    calls.push(call);
    const route = routes[`${call.method} ${new URL(call.url, "http://localhost").pathname}`];
    const reply = typeof route === "function" ? route(call) : (route ?? { status: 599 });
    return new Response(reply.body === undefined ? null : JSON.stringify(reply.body), {
      status: reply.status,
    });
  });
  return { fetch: fn as unknown as typeof fetch, calls };
}

let tokens = 0;
const tokenRoute = (): Route => () => {
  tokens += 1;
  return { status: 200, body: { token: `token-${tokens}`, expiresIn: 300, expiresAt: "" } };
};

const at = (path: string, hash = "", search = "") => ({ pathname: path, search, hash });

async function createdMap(): Promise<FakeMapT> {
  await waitFor(() => expect(fake.maps.length).toBe(1));
  return fake.maps[0] as FakeMapT;
}

const notAvailable = () =>
  screen.findByRole("heading", { level: 1, name: "This map is not available" });

beforeEach(() => {
  fake.maps.length = 0;
  fake.popups.length = 0;
  tokens = 0;
});
afterEach(() => {
  vi.useRealTimers();
});

describe("ViewerApp", () => {
  it("loads a public map anonymously and shows its title and layers", async () => {
    const { fetch, calls } = fakeFetch({
      "GET /pub/maps/city/style.json": { status: 200, body: STYLE },
    });
    render(<ViewerApp location={at("/m/city")} fetch={fetch} />);
    const map = await createdMap();
    expect(calls).toHaveLength(1);
    expect(calls[0]?.headers.authorization).toBeUndefined();
    expect(calls[0]?.credentials).toBe("omit");
    expect(map.options.style).toEqual(STYLE);
    expect(screen.getByRole("heading", { level: 1, name: "City parks" })).toBeInTheDocument();
    expect(screen.getByText("Every park in the city.")).toBeInTheDocument();
    expect(screen.getByRole("region", { name: "Map: City parks" })).toBeInTheDocument();
    expect(screen.getByRole("checkbox", { name: "Parks" })).toBeChecked();
    expect(screen.getByRole("checkbox", { name: "Roads" })).not.toBeChecked();
    expect(document.title).toBe("City parks");
    // Without a key there is no token to add.
    expect(map.options.transformRequest("http://localhost:3000/ogc/x")).toBeUndefined();
  });

  it("says the operator's note beside the page, out of its CSS's reach (D-208)", async () => {
    const style = {
      ...STYLE,
      metadata: { ...STYLE.metadata, "karta:note": "Made by a visitor." },
    };
    const { fetch } = fakeFetch({ "GET /pub/maps/city/style.json": { status: 200, body: style } });
    render(<ViewerApp location={at("/m/city", "", "?embed=1")} fetch={fetch} />);
    await createdMap();
    const note = screen.getByRole("complementary", { name: "About this map" });
    expect(note).toHaveTextContent("Made by a visitor.");
    expect(note.closest(".karta-page")).toBeNull();
  });

  it("switches a group's layers together, with a mixed state, and folds it (D-174)", async () => {
    const [parks, roads] = STYLE.metadata["karta:layers"];
    const style = {
      ...STYLE,
      metadata: {
        ...STYLE.metadata,
        "karta:groups": [{ id: "g1", title: "Base", folded: true }],
        "karta:layers": [
          { ...parks, group: "g1" },
          { ...roads, group: "g1" },
        ],
      },
    };
    const { fetch } = fakeFetch({ "GET /pub/maps/city/style.json": { status: 200, body: style } });
    render(<ViewerApp location={at("/m/city")} fetch={fetch} />);
    const map = await createdMap();
    act(() => map.fire("style.load"));
    const fold = screen.getByRole("button", { name: "Layers in Base" });
    expect(fold).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByRole("checkbox", { name: "Parks" })).not.toBeInTheDocument();
    await userEvent.click(fold);
    expect(fold).toHaveAttribute("aria-expanded", "true");

    const group = screen.getByRole("group", { name: "Base" });
    const all = within(group).getByRole("checkbox", { name: "Base" });
    const layers = () =>
      ["Parks", "Roads"].map(
        (name) => within(group).getByRole<HTMLInputElement>("checkbox", { name }).checked,
      );
    expect(all).toBePartiallyChecked();
    expect(layers()).toEqual([true, false]);
    await userEvent.click(all);
    expect(all).not.toBePartiallyChecked();
    expect(all).toBeChecked();
    expect(layers()).toEqual([true, true]);
    await userEvent.click(all);
    expect(all).not.toBeChecked();
    expect(layers()).toEqual([false, false]);
    expect(map.setLayoutProperty).toHaveBeenCalledWith("karta:parks:fill", "visibility", "none");
    await userEvent.click(within(group).getByRole("checkbox", { name: "Roads" }));
    expect(all).toBePartiallyChecked();
  });

  it("shows the page its author designed instead of the usual one (D-203)", async () => {
    const block = (id: string, rest: object) => ({ id, ...rest });
    const style = {
      ...STYLE,
      metadata: {
        ...STYLE.metadata,
        "karta:images": "/pub/maps/city/images/",
        "karta:basemap": "b1",
        "karta:basemaps": [
          { id: "b1", name: "Streets" },
          { id: "b2", name: "Aerial" },
        ],
        "karta:design": {
          version: 1,
          panels: [
            {
              id: "p1",
              place: "dock-left",
              blocks: [
                block("t", { type: "title", text: "Green city" }),
                block("x", { type: "text", text: "**Own** words." }),
                block("i", { type: "picture", image: "logo.png", alt: "Our logo" }),
                block("g", {
                  type: "button",
                  label: "Unsafe",
                  action: { type: "link", href: "javascript:alert(1)" },
                }),
                block("h", {
                  type: "button",
                  label: "Safe",
                  action: { type: "link", href: "https://example.org" },
                }),
                block("f", {
                  type: "button",
                  label: "Only oaks",
                  action: { type: "link", href: '#filter={"q":["oak"]}' },
                }),
                block("n", { type: "title", text: "Phones only", show: { desktop: false } }),
                block("l", { type: "layers", only: ["l-parks"] }),
                block("s", { type: "basemaps", basemaps: ["b2"] }),
              ],
            },
          ],
        },
      },
    };
    const { fetch, calls } = fakeFetch({
      "GET /pub/maps/city/style.json": { status: 200, body: style },
    });
    render(<ViewerApp location={at("/m/city")} fetch={fetch} />);
    const map = await createdMap();
    act(() => map.fire("style.load"));
    expect(await screen.findByRole("heading", { name: "Green city" })).toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "City parks" })).not.toBeInTheDocument();
    expect(screen.queryByText("Phones only")).not.toBeInTheDocument();
    expect(screen.getByRole("img", { name: "Our logo" })).toHaveAttribute(
      "src",
      "/pub/maps/city/images/logo.png",
    );
    expect(screen.queryByRole("link", { name: /Unsafe/ })).not.toBeInTheDocument();
    expect(screen.getByRole("link", { name: /Safe/ })).toHaveAttribute(
      "href",
      "https://example.org",
    );
    const filter = screen.getByRole("link", { name: "Only oaks" });
    expect(filter).toHaveAttribute("href", '#filter={"q":["oak"]}');
    expect(filter).not.toHaveAttribute("target");
    expect(screen.queryByRole("checkbox", { name: "Roads" })).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole("checkbox", { name: "Parks" }));
    expect(map.setLayoutProperty).toHaveBeenCalledWith("karta:parks:fill", "visibility", "none");

    await userEvent.click(screen.getByRole("radio", { name: "Aerial" }));
    await waitFor(() => expect(calls.at(-1)?.url).toBe("/pub/maps/city/style.json?basemap=b2"));
    // Into the same map, not a new one.
    await waitFor(() => expect(map.setStyle).toHaveBeenCalled());
    expect(fake.maps).toHaveLength(1);
  });

  it("leaves the title that came with the page until its own is there", async () => {
    const opening = document.createElement("div");
    opening.id = "karta-opening";
    document.body.append(opening);
    const { fetch } = fakeFetch({ "GET /pub/maps/city/style.json": { status: 200, body: STYLE } });
    render(<ViewerApp location={at("/m/city")} fetch={fetch} />);
    expect(opening).toBeInTheDocument();
    // It says so already: not twice.
    expect(screen.queryByText("Loading map…")).not.toBeInTheDocument();
    expect(await screen.findByRole("heading", { name: "City parks" })).toBeInTheDocument();
    expect(opening).not.toBeInTheDocument();
  });

  it("exchanges a key for a map token and sends it only as a header", async () => {
    const { fetch, calls } = fakeFetch({
      "POST /api/tile-tokens": tokenRoute(),
      "GET /pub/maps/city/style.json": { status: 200, body: STYLE },
    });
    render(<ViewerApp location={at("/m/city", `#key=${KEY}`)} fetch={fetch} />);
    const map = await createdMap();
    expect(calls.map((call) => `${call.method} ${call.url}`)).toEqual([
      "POST /api/tile-tokens",
      "GET /pub/maps/city/style.json",
    ]);
    expect(calls[0]?.headers.authorization).toBe(`Bearer ${KEY}`);
    expect(calls[0]?.credentials).toBe("omit");
    expect(calls[1]?.headers.authorization).toBe("Bearer token-1");
    for (const call of calls) expect(call.url).not.toContain(KEY);

    const origin = window.location.origin;
    expect(map.options.transformRequest(`${origin}/ogc/collections/parks/tiles/1/2/3`)).toEqual({
      url: `${origin}/ogc/collections/parks/tiles/1/2/3`,
      headers: { Authorization: "Bearer token-1" },
    });
    expect(map.options.transformRequest(`${origin}/pub/fonts/a/0-255.pbf`)?.headers).toEqual({
      Authorization: "Bearer token-1",
    });
    expect(map.options.transformRequest(`${origin}/api/maps`)).toBeUndefined();
    expect(map.options.transformRequest("https://tiles.example.com/ogc/x")).toBeUndefined();
  });

  it("opens a private map shared with the signed-in user's team with a session token (D-133)", async () => {
    const { fetch, calls } = fakeFetch({
      "POST /api/tile-tokens": tokenRoute(),
      "GET /pub/maps/city/style.json": (call) =>
        call.headers.authorization === "Bearer token-1"
          ? { status: 200, body: STYLE }
          : { status: 404, body: { error: "map_not_found" } },
    });
    render(<ViewerApp location={at("/m/city")} fetch={fetch} />);
    const map = await createdMap();
    expect(calls.map((call) => `${call.method} ${call.url}`)).toEqual([
      "GET /pub/maps/city/style.json",
      "POST /api/tile-tokens",
      "GET /pub/maps/city/style.json",
    ]);
    // The session goes as its cookie, never as a header.
    expect(calls[1]?.credentials).toBe("same-origin");
    expect(calls[1]?.headers.authorization).toBeUndefined();
    expect(map.options.transformRequest(`${window.location.origin}/ogc/x`)?.headers).toEqual({
      Authorization: "Bearer token-1",
    });
  });

  it("shows the not-available page for a private map when nobody is signed in", async () => {
    const { fetch, calls } = fakeFetch({
      "GET /pub/maps/city/style.json": { status: 404, body: { error: "map_not_found" } },
      "POST /api/tile-tokens": { status: 401, body: { error: "unauthenticated" } },
    });
    render(<ViewerApp location={at("/m/city")} fetch={fetch} />);
    expect(await notAvailable()).toBeInTheDocument();
    expect(calls).toHaveLength(2);
    expect(fake.maps).toHaveLength(0);
  });

  it("refreshes the map token a minute before it expires", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const { fetch, calls } = fakeFetch({
      "POST /api/tile-tokens": tokenRoute(),
      "GET /pub/maps/city/style.json": { status: 200, body: STYLE },
    });
    render(<ViewerApp location={at("/m/city", `#key=${KEY}`)} fetch={fetch} />);
    const map = await createdMap();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(240_000);
    });
    expect(calls.filter((call) => call.method === "POST")).toHaveLength(2);
    expect(map.options.transformRequest(`${window.location.origin}/pub/x`)?.headers).toEqual({
      Authorization: "Bearer token-2",
    });
  });

  it("shows the not-available page when the key is refused", async () => {
    const { fetch, calls } = fakeFetch({
      "POST /api/tile-tokens": { status: 401, body: { error: "invalid_api_key" } },
    });
    render(<ViewerApp location={at("/m/city", `#key=${KEY}`)} fetch={fetch} />);
    expect(await notAvailable()).toBeInTheDocument();
    expect(calls).toHaveLength(1);
    expect(fake.maps).toHaveLength(0);
  });

  it("shows the not-available page for a malformed key without asking the server", async () => {
    const { fetch, calls } = fakeFetch({});
    render(<ViewerApp location={at("/m/city", "#key=nope")} fetch={fetch} />);
    expect(await notAvailable()).toBeInTheDocument();
    expect(calls).toHaveLength(0);
  });

  it.each([401, 404])("shows the not-available page when the style answers %i", async (status) => {
    const { fetch } = fakeFetch({
      "GET /pub/maps/secret/style.json": {
        status,
        body: { error: "map_not_found", message: "No map." },
      },
    });
    render(<ViewerApp location={at("/m/secret")} fetch={fetch} />);
    expect(await notAvailable()).toBeInTheDocument();
    expect(document.title).toBe("Map not available");
  });

  it("shows the not-available page for /m/ alone", async () => {
    const { fetch, calls } = fakeFetch({});
    render(<ViewerApp location={at("/m/")} fetch={fetch} />);
    expect(await notAvailable()).toBeInTheDocument();
    expect(calls).toHaveLength(0);
  });

  it("offers to try again after another failure", async () => {
    let fail = true;
    const { fetch } = fakeFetch({
      "GET /pub/maps/city/style.json": () =>
        fail ? { status: 500 } : { status: 200, body: STYLE },
    });
    render(<ViewerApp location={at("/m/city")} fetch={fetch} />);
    expect(
      await screen.findByRole("heading", { name: "The map could not be loaded" }),
    ).toBeInTheDocument();
    fail = false;
    await userEvent.click(screen.getByRole("button", { name: "Try again" }));
    await createdMap();
  });

  it("toggles a layer's style layers from the switcher", async () => {
    const { fetch } = fakeFetch({ "GET /pub/maps/city/style.json": { status: 200, body: STYLE } });
    render(<ViewerApp location={at("/m/city")} fetch={fetch} />);
    const map = await createdMap();
    act(() => map.fire("style.load"));
    // The initial state is applied once the style is in.
    expect(map.setLayoutProperty).toHaveBeenCalledWith("karta:roads:a", "visibility", "none");
    map.setLayoutProperty.mockClear();

    await userEvent.click(screen.getByRole("checkbox", { name: "Parks" }));
    expect(map.setLayoutProperty).toHaveBeenCalledWith("karta:parks:fill", "visibility", "none");
    expect(map.setLayoutProperty).toHaveBeenCalledWith("karta:parks:line", "visibility", "none");
    expect(screen.getByRole("checkbox", { name: "Parks" })).not.toBeChecked();

    map.setLayoutProperty.mockClear();
    screen.getByRole("checkbox", { name: "Roads" }).focus();
    await userEvent.keyboard(" ");
    expect(map.setLayoutProperty).toHaveBeenCalledWith("karta:roads:a", "visibility", "visible");
  });

  it("collapses the layer list and the description", async () => {
    const { fetch } = fakeFetch({ "GET /pub/maps/city/style.json": { status: 200, body: STYLE } });
    render(<ViewerApp location={at("/m/city")} fetch={fetch} />);
    await createdMap();
    const layers = screen.getByRole("button", { name: "Layers" });
    expect(layers).toHaveAttribute("aria-expanded", "true");
    await userEvent.click(layers);
    expect(layers).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByRole("checkbox", { name: "Parks" })).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Description" }));
    expect(screen.queryByText("Every park in the city.")).not.toBeVisible();
  });

  it("starts folded on a phone", async () => {
    vi.stubGlobal("matchMedia", () => ({ matches: true }));
    try {
      const { fetch } = fakeFetch({
        "GET /pub/maps/city/style.json": { status: 200, body: STYLE },
      });
      render(<ViewerApp location={at("/m/city")} fetch={fetch} />);
      await createdMap();
      for (const name of ["Description", "Layers"]) {
        expect(screen.getByRole("button", { name })).toHaveAttribute("aria-expanded", "false");
      }
      await userEvent.click(screen.getByRole("button", { name: "Measure distance" }));
      expect(screen.getByRole("region", { name: "Distance" })).toHaveTextContent("Tap the map");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("fits to the style's camera", async () => {
    const { fetch } = fakeFetch({ "GET /pub/maps/city/style.json": { status: 200, body: STYLE } });
    render(<ViewerApp location={at("/m/city")} fetch={fetch} />);
    const map = await createdMap();
    await userEvent.click(screen.getByRole("button", { name: "Fit the map" }));
    expect(map.easeTo).toHaveBeenCalledWith({
      center: [13.4, 52.5],
      zoom: 11,
      bearing: 0,
      pitch: 0,
    });
  });

  it("answers a click and the pointer as the author set it (D-206)", async () => {
    const [parks, roads] = STYLE.metadata["karta:layers"];
    const style = {
      ...STYLE,
      metadata: {
        ...STYLE.metadata,
        "karta:layers": [
          {
            ...parks,
            interaction: { click: "side", text: "# {name}", hover: "both", label: "{name}!" },
          },
          { ...roads, visible: true, interaction: { click: "none" } },
        ],
      },
    };
    const { fetch } = fakeFetch({ "GET /pub/maps/city/style.json": { status: 200, body: style } });
    render(<ViewerApp location={at("/m/city")} fetch={fetch} />);
    const map = await createdMap();
    const setData = vi.fn();
    map.getSource.mockReturnValue({ setData });
    const geometry = { type: "Point", coordinates: [1, 2] };
    const here = { point: { x: 1, y: 2 }, lngLat: { lng: 13, lat: 52 } };
    // The road lies on top, but lets the click through.
    map.queryRenderedFeatures.mockReturnValue([
      { layer: { id: "karta:roads:a" }, properties: {} },
      { layer: { id: "karta:parks:fill" }, properties: { name: "Oak *grove*" }, geometry },
    ]);
    map.fire("click", here);
    const popup = fake.popups[0] as FakePopupT;
    expect(popup.options).toMatchObject({ className: expect.stringContaining("karta-popup-side") });
    await waitFor(() =>
      expect(popup.content?.querySelector("h1, h2, h3, h4, strong, p")).toHaveTextContent(
        "Oak *grove*",
      ),
    );
    expect(popup.content?.querySelector("dl")).toBeNull();

    map.fire("mousemove", here);
    await waitFor(() => expect(fake.popups).toHaveLength(2));
    expect((fake.popups[1] as FakePopupT).text).toBe("Oak *grove*!");
    expect(setData).toHaveBeenLastCalledWith(
      expect.objectContaining({ features: [{ type: "Feature", properties: {}, geometry }] }),
    );
    expect(map.canvas.style.cursor).toBe("pointer");
    map.fire("mouseout");
    expect((fake.popups[1] as FakePopupT).removed).toBe(true);
    expect(map.canvas.style.cursor).toBe("");

    // Layers that only answer a click get the hand too; one that doesn't, none.
    map.queryRenderedFeatures.mockReturnValue([{ layer: { id: "karta:roads:a" }, properties: {} }]);
    map.fire("mousemove", here);
    await new Promise((done) => requestAnimationFrame(done));
    expect(map.canvas.style.cursor).toBe("");

    // A finger doesn't hover: the mouse move that a browser sends after a tap is left alone.
    map.queryRenderedFeatures.mockReturnValue([
      { layer: { id: "karta:parks:fill" }, properties: { name: "Oak" }, geometry },
    ]);
    const pointer = (pointerType: string) => {
      const event = new Event("pointerdown");
      Object.assign(event, { pointerType });
      map.container.dispatchEvent(event);
    };
    pointer("touch");
    map.fire("mousemove", here);
    await new Promise((done) => requestAnimationFrame(done));
    expect(fake.popups).toHaveLength(2);
    // The mouse of the same device still does.
    pointer("mouse");
    map.fire("mousemove", here);
    await waitFor(() => expect(fake.popups).toHaveLength(3));
  });

  it("shows a hand over what can be clicked, without any hover effect", async () => {
    const { fetch } = fakeFetch({ "GET /pub/maps/city/style.json": { status: 200, body: STYLE } });
    render(<ViewerApp location={at("/m/city")} fetch={fetch} />);
    const map = await createdMap();
    map.queryRenderedFeatures.mockReturnValue([
      { layer: { id: "karta:parks:fill" }, properties: {} },
    ]);
    const here = { point: { x: 1, y: 2 }, lngLat: { lng: 13, lat: 52 } };
    map.fire("mousemove", here);
    await waitFor(() => expect(map.canvas.style.cursor).toBe("pointer"));
    map.fire("movestart");
    expect(map.canvas.style.cursor).toBe("");
  });

  it("goes to saved views, keeps to the limits and opens with a flight (D-206)", async () => {
    const view = { id: "v1", name: "Old town", center: [1, 2], zoom: 5, layers: ["l-roads"] };
    const design = {
      version: 1,
      look: { background: "#0f172a", radius: 4 },
      scene: { background: "#101820" },
      flight: true,
      limits: { minZoom: 3, area: [0, 0, 10, 10] },
      views: [view],
      panels: [{ id: "p", place: "left", blocks: [{ id: "b", type: "views" }] }],
    };
    const style = { ...STYLE, metadata: { ...STYLE.metadata, "karta:design": design } };
    const { fetch } = fakeFetch({ "GET /pub/maps/city/style.json": { status: 200, body: style } });
    const { container } = render(<ViewerApp location={at("/m/city")} fetch={fetch} />);
    const map = await createdMap();
    act(() => map.fire("style.load"));
    expect(map.setMinZoom).toHaveBeenLastCalledWith(3);
    expect(map.setMaxZoom).toHaveBeenLastCalledWith(null);
    expect(map.setMaxBounds).toHaveBeenLastCalledWith([0, 0, 10, 10]);
    expect(map.jumpTo).toHaveBeenCalledTimes(1);
    expect(map.flyTo).toHaveBeenCalledTimes(1);
    const page = container.querySelector<HTMLElement>(".karta-page");
    expect(page?.style.getPropertyValue("--karta-panel-radius")).toBe("4px");
    // The colour behind the map (D-230), which the page's own CSS can still change.
    expect(page?.style.getPropertyValue("--karta-behind")).toBe("#101820");
    map.setLayoutProperty.mockClear();
    const button = await screen.findByRole("button", { name: "Old town" });
    await userEvent.click(button);
    expect(map.flyTo).toHaveBeenLastCalledWith({ center: [1, 2], zoom: 5, bearing: 0, pitch: 0 });
    expect(button).toHaveAttribute("aria-pressed", "true");
    expect(map.setLayoutProperty).toHaveBeenCalledWith("karta:parks:fill", "visibility", "none");
    expect(map.setLayoutProperty).toHaveBeenCalledWith("karta:roads:a", "visibility", "visible");
    act(() => map.fire("movestart", { originalEvent: {} }));
    expect(button).toHaveAttribute("aria-pressed", "false");
  });

  it("filters the map, its numbers and the address by a part of a chart (D-211, D-213)", async () => {
    const design = {
      version: 1,
      panels: [
        {
          id: "p",
          place: "left",
          blocks: [
            { id: "n", type: "number", layer: "l-parks", text: "{value} parks" },
            { id: "c", type: "chart", form: "pie", field: "kind", layer: "l-parks" },
            { id: "f", type: "filter", form: "range", field: "size", layer: "l-parks" },
          ],
        },
      ],
    };
    const fields = {
      kind: "vector",
      sourceType: "upload",
      primaryKey: "gid",
      attributes: [
        { name: "gid", type: "integer" },
        { name: "kind", type: "text" },
        { name: "size", type: "integer" },
      ],
    };
    const own = ["==", ["get", "open"], true];
    const style = {
      ...STYLE,
      layers: STYLE.layers.map((l) => (l.id === "karta:parks:line" ? { ...l, filter: own } : l)),
      metadata: {
        ...STYLE.metadata,
        "karta:design": design,
        "karta:filterFields": { "l-parks": fields },
      },
    };
    const filters = (call: Call) => new URL(call.url, "http://x").searchParams.get("filters");
    const { fetch, calls } = fakeFetch({
      "GET /pub/maps/city/style.json": { status: 200, body: style },
      "GET /pub/maps/city/data/n": (call) => ({
        status: 200,
        body: { kind: "number", rows: 1, value: filters(call) ? 7 : 1234 },
      }),
      "GET /pub/maps/city/data/c": {
        status: 200,
        body: {
          kind: "parts",
          rows: 4,
          parts: [
            { value: "Meadow", y: 3 },
            { value: null, y: 1 },
          ],
          rest: null,
        },
      },
      "GET /pub/maps/city/data/f": {
        status: 503,
        body: { error: "totals_timed_out", message: "Too much to add up." },
      },
    });
    // A choice of a filter that the map doesn't have, from an old link.
    window.history.replaceState(null, "", '/m/city#key=x&filter={"gone":{"on":true}}');
    try {
      render(<ViewerApp location={at("/m/city")} fetch={fetch} />);
      const map = await createdMap();
      act(() => map.fire("style.load"));
      expect(await screen.findByText("1,234")).toBeInTheDocument();
      expect(screen.getByText("Too much to add up.")).toBeInTheDocument();
      const asked = calls.find((call) => call.url.includes("/data/n"));
      expect(asked?.url).toBe("/pub/maps/city/data/n?bbox=13%2C52%2C14%2C53");
      expect(map.setFilter).not.toHaveBeenCalled();
      expect(screen.queryByText("The map is filtered")).not.toBeInTheDocument();

      await userEvent.click(screen.getByRole("button", { name: /Meadow/ }));
      expect(await screen.findByText("7")).toBeInTheDocument();
      expect(window.location.hash).toContain("key=x");
      const said = new URLSearchParams(window.location.hash.slice(1)).get("filter");
      expect(JSON.parse(said ?? "")).toEqual({ c: { in: ["Meadow"] } });
      const set = (id: string) => map.setFilter.mock.calls.findLast((call) => call[0] === id)?.[1];
      await waitFor(() => expect(JSON.stringify(set("karta:parks:fill"))).toContain("Meadow"));
      // Beside the style's own filter, and on this layer only.
      expect(JSON.stringify(set("karta:parks:line"))).toContain(JSON.stringify(own));
      expect(set("karta:roads:a")).toBeUndefined();

      await userEvent.click(screen.getByRole("button", { name: "Clear filters" }));
      await waitFor(() => expect(set("karta:parks:fill")).toBeNull());
      expect(set("karta:parks:line")).toEqual(own);

      // A link to this same map: the page stays, takes the filters and keeps the key.
      window.location.hash = '#filter={"c":{"in":["Meadow"]}}';
      expect(await screen.findByText("The map is filtered")).toBeInTheDocument();
      await waitFor(() => expect(JSON.stringify(set("karta:parks:fill"))).toContain("Meadow"));
      expect(window.location.hash).toContain("key=x");
      window.location.hash = "";
      await waitFor(() =>
        expect(screen.queryByText("The map is filtered")).not.toBeInTheDocument(),
      );
      expect(window.location.hash).toBe("#key=x");
      expect(await screen.findByText("1,234")).toBeInTheDocument();
    } finally {
      window.history.replaceState(null, "", "/");
    }
  });

  it("shows a clicked kartaCMS feature's properties in a popup", async () => {
    const { fetch } = fakeFetch({ "GET /pub/maps/city/style.json": { status: 200, body: STYLE } });
    render(<ViewerApp location={at("/m/city")} fetch={fetch} />);
    const map = await createdMap();
    const properties = Object.fromEntries(
      Array.from({ length: 60 }, (_, index) => [`p${index}`, `<i>${index}</i>`]),
    );
    map.queryRenderedFeatures.mockReturnValue([
      { layer: { id: "background" }, properties: { basemap: true } },
      { layer: { id: "karta:parks:fill" }, properties },
    ]);
    map.fire("click", { point: { x: 1, y: 2 }, lngLat: { lng: 13, lat: 52 } });
    const popup = fake.popups[0] as FakePopupT;
    expect(popup.content?.textContent).toContain("Parks");
    expect(popup.content?.querySelectorAll("dt")).toHaveLength(50);
    expect(popup.content?.querySelector("i")).toBeNull();
    expect(popup.content?.textContent).toContain("<i>0</i>");

    // A click on the basemap only closes it.
    map.queryRenderedFeatures.mockReturnValue([{ layer: { id: "water" }, properties: {} }]);
    map.fire("click", { point: { x: 1, y: 2 }, lngLat: { lng: 13, lat: 52 } });
    expect(popup.removed).toBe(true);
    expect(fake.popups).toHaveLength(1);
  });

  it("draws a Markdown field once its popup is open (D-189)", async () => {
    const fields = [{ name: "about", kind: "text", display: "markdown" }];
    const [first, ...rest] = STYLE.metadata["karta:layers"];
    const style = {
      ...STYLE,
      metadata: { ...STYLE.metadata, "karta:layers": [{ ...first, fields }, ...rest] },
    };
    const { fetch } = fakeFetch({ "GET /pub/maps/city/style.json": { status: 200, body: style } });
    render(<ViewerApp location={at("/m/city")} fetch={fetch} />);
    const map = await createdMap();
    map.queryRenderedFeatures.mockReturnValue([
      { layer: { id: "karta:parks:fill" }, properties: { about: "**old** <i>oak</i>" } },
    ]);
    map.fire("click", { point: { x: 1, y: 2 }, lngLat: { lng: 13, lat: 52 } });
    const content = (fake.popups[0] as FakePopupT).content;
    await waitFor(() => expect(content?.querySelector("strong")).toHaveTextContent("old"));
    expect(content?.textContent).toContain("<i>oak</i>");
  });

  describe("photos and files (D-186)", () => {
    const PHOTO = {
      id: "a1",
      kind: "image",
      status: "ready",
      filename: null,
      caption: "Old oak",
      size: 10,
      width: 1,
      height: 1,
      small: "https://files.example/s",
      large: "https://files.example/l",
      file: null,
      error: null,
      createdAt: "2026-12-24T00:00:00Z",
    };
    const [parks, roads] = STYLE.metadata["karta:layers"];
    const style = {
      ...STYLE,
      metadata: {
        ...STYLE.metadata,
        "karta:search": { features: true, places: false },
        "karta:layers": [
          { ...parks, attachments: { data: "d1", idAttribute: null } },
          { ...roads, attachments: "later" },
        ],
      },
    };
    const PATH = "GET /pub/maps/city/layers/parks/items/7/attachments";
    const click = (map: FakeMapT, feature: Record<string, unknown>) => {
      map.queryRenderedFeatures.mockReturnValue([{ properties: {}, ...feature }]);
      map.fire("click", { point: { x: 1, y: 2 }, lngLat: { lng: 13, lat: 52 } });
      return fake.popups.at(-1) as FakePopupT;
    };

    it("asks for a clicked feature's with the map token, and shows them", async () => {
      const { fetch, calls } = fakeFetch({
        "POST /api/tile-tokens": tokenRoute(),
        "GET /pub/maps/city/style.json": { status: 200, body: style },
        [PATH]: { status: 200, body: { attachments: [PHOTO] } },
      });
      render(<ViewerApp location={at("/m/city", `#key=${KEY}`, "?embed=1")} fetch={fetch} />);
      const popup = click(await createdMap(), { id: 7, layer: { id: "karta:parks:line" } });
      await waitFor(() =>
        expect(
          popup.content?.querySelector('button[aria-label="Open photo 1 of 1: Old oak"]'),
        ).not.toBeNull(),
      );
      const call = calls.at(-1);
      expect(call?.url).toBe("/pub/maps/city/layers/parks/items/7/attachments?data=d1");
      expect(call?.headers.authorization).toBe("Bearer token-1");
      expect(call?.credentials).toBe("omit");
    });

    it("asks for nothing without a hint it knows or a safe id, and a refusal leaves the popup", async () => {
      const { fetch, calls } = fakeFetch({
        "GET /pub/maps/city/style.json": { status: 200, body: style },
        [PATH]: { status: 429, body: {} },
      });
      render(<ViewerApp location={at("/m/city")} fetch={fetch} />);
      const map = await createdMap();
      click(map, { id: 7, layer: { id: "karta:roads:a" } });
      click(map, { id: 2 ** 60, layer: { id: "karta:parks:fill" } });
      click(map, { layer: { id: "karta:parks:fill" } });
      expect(calls).toHaveLength(1);
      const popup = click(map, { id: 7, layer: { id: "karta:parks:fill" } });
      expect(popup.content?.querySelector(".karta-popup-attachments")).not.toBeNull();
      await waitFor(() =>
        expect(popup.content?.querySelector(".karta-popup-attachments")).toBeNull(),
      );
      expect(popup.content?.textContent).toContain("Parks");
    });

    it("asks for a search hit's, and opens no popup when something else was clicked meanwhile", async () => {
      let answer: (() => void) | undefined;
      const { fetch: plain, calls } = fakeFetch({
        "GET /pub/maps/city/style.json": { status: 200, body: style },
        "GET /pub/maps/city/search": {
          status: 200,
          body: {
            results: [
              {
                layerId: "l-parks",
                layerSlug: "parks",
                layerTitle: "Parks",
                featureId: 7,
                attribute: "name",
                value: "Mauerpark",
                bbox: [13.4, 52.54, 13.41, 52.55],
              },
            ],
          },
        },
        "GET /ogc/collections/parks/items/7": { status: 200, body: { properties: { id: 7 } } },
        [PATH]: { status: 200, body: { attachments: [PHOTO] } },
      });
      let hold = false;
      const fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        if (hold && String(input).startsWith("/ogc/")) {
          await new Promise<void>((resolve) => {
            answer = resolve;
          });
        }
        return plain(input, init);
      }) as typeof globalThis.fetch;
      render(<ViewerApp location={at("/m/city")} fetch={fetch} />);
      const map = await createdMap();
      const pick = async () => {
        const box = screen.getByRole("combobox");
        await userEvent.clear(box);
        await userEvent.type(box, "Mauer");
        const list = await screen.findByRole("listbox", { name: "Search results" });
        fireEvent.mouseDown(within(list).getAllByRole("option")[0] as HTMLElement);
      };
      await pick();
      await waitFor(() =>
        expect(
          (fake.popups[0] as FakePopupT | undefined)?.content?.querySelector("button"),
        ).toBeTruthy(),
      );
      expect(calls.at(-1)?.url).toBe("/pub/maps/city/layers/parks/items/7/attachments?data=d1");

      hold = true;
      await pick();
      await waitFor(() => expect(answer).toBeDefined());
      click(map, { layer: { id: "karta:roads:a" } });
      expect(fake.popups).toHaveLength(2);
      await act(async () => {
        answer?.();
        await new Promise((resolve) => setTimeout(resolve, 20));
      });
      expect(fake.popups).toHaveLength(2);
    });
  });

  describe("search (D-134, D-135)", () => {
    const SEARCHABLE = {
      ...STYLE,
      metadata: { ...STYLE.metadata, "karta:search": { features: true, places: true } },
    };
    const routes = () => ({
      "POST /api/tile-tokens": tokenRoute(),
      "GET /pub/maps/city/style.json": { status: 200, body: SEARCHABLE },
      "GET /pub/maps/city/search": {
        status: 200,
        body: {
          results: [
            {
              layerId: "l-parks",
              layerSlug: "parks",
              layerTitle: "Parks",
              featureId: 7,
              attribute: "name",
              value: "Mauerpark",
              bbox: [13.4, 52.54, 13.41, 52.55],
            },
          ],
        },
      },
      "GET /pub/geocode": {
        status: 200,
        body: { places: [{ label: "Mauerstraße, Berlin", point: [13.38, 52.51], bbox: null }] },
      },
      "GET /ogc/collections/parks/items/7": {
        status: 200,
        body: { type: "Feature", properties: { name: "Mauerpark", area_ha: 8 } },
      },
    });

    it("shows a Markdown field's hit as one line without marks (D-189)", async () => {
      const fields = [{ name: "name", kind: "text", label: "Name", display: "markdown" }];
      const all = routes();
      const style = structuredClone(SEARCHABLE);
      Object.assign(style.metadata["karta:layers"][0] as object, { fields });
      const found = structuredClone(all["GET /pub/maps/city/search"].body);
      Object.assign(found.results[0] as object, { value: "## The **Mauerpark**\n\ntext" });
      const { fetch, calls } = fakeFetch({
        ...all,
        "GET /pub/maps/city/style.json": { status: 200, body: style },
        "GET /pub/maps/city/search": { status: 200, body: found },
      });
      render(<ViewerApp location={at("/m/city", `#key=${KEY}`)} fetch={fetch} />);
      await createdMap();
      const box = screen.getByRole("combobox", { name: "Search features and places" });
      await userEvent.type(box, "Mauer");
      const list = await screen.findByRole("listbox", { name: "Search results" });
      const [first] = within(list).getAllByRole("option");
      expect(first?.textContent).toBe("The MauerparkParks · Name");
      fireEvent.mouseDown(first as HTMLElement);
      expect(box).toHaveValue("The Mauerpark");

      // The shown text isn't searched for, since the stored one differs: the hits stay.
      const searches = () => calls.filter((c) => c.url.startsWith("/pub/maps/city/search")).length;
      const before = searches();
      await new Promise((resolve) => setTimeout(resolve, 400));
      expect(searches()).toBe(before);
      fireEvent.keyDown(box, { key: "ArrowDown" });
      expect(screen.getAllByRole("option")).toHaveLength(2);
      await userEvent.type(box, "s");
      await waitFor(() => expect(searches()).toBe(before + 1));
    });

    it.each([
      ["folds the panel and puts the keyboard away on a phone", true],
      ["leaves the panel open on a wide screen", false],
    ])("%s when a result is picked", async (_name, phone) => {
      vi.stubGlobal("matchMedia", () => ({ matches: phone }));
      try {
        const { fetch } = fakeFetch(routes());
        render(<ViewerApp location={at("/m/city", `#key=${KEY}`)} fetch={fetch} />);
        await createdMap();
        const layers = screen.getByRole("button", { name: "Layers" });
        if (phone) await userEvent.click(layers);
        expect(layers).toHaveAttribute("aria-expanded", "true");
        const box = screen.getByRole("combobox", { name: "Search features and places" });
        await userEvent.type(box, "Mauer");
        const [first] = await screen.findAllByRole("option");
        fireEvent.mouseDown(first as HTMLElement);
        expect(layers).toHaveAttribute("aria-expanded", String(!phone));
        expect(document.activeElement === box).toBe(!phone);
        // It can be opened again.
        await userEvent.click(layers);
        expect(layers).toHaveAttribute("aria-expanded", String(phone));
      } finally {
        vi.unstubAllGlobals();
      }
    });

    it("clears the search with its button and keeps the focus in the box", async () => {
      const { fetch } = fakeFetch(routes());
      render(<ViewerApp location={at("/m/city", `#key=${KEY}`)} fetch={fetch} />);
      await createdMap();
      const box = screen.getByRole("combobox", { name: "Search features and places" });
      expect(screen.queryByRole("button", { name: "Clear search" })).not.toBeInTheDocument();
      await userEvent.type(box, "Mauer");
      await userEvent.click(screen.getByRole("button", { name: "Clear search" }));
      expect(box).toHaveValue("");
      expect(box).toHaveFocus();
    });

    it("finds features with the map token and places, then shows the pick", async () => {
      const { fetch, calls } = fakeFetch(routes());
      render(<ViewerApp location={at("/m/city", `#key=${KEY}`)} fetch={fetch} />);
      const map = await createdMap();
      await userEvent.type(
        screen.getByRole("combobox", { name: "Search features and places" }),
        "Mauer",
      );
      const list = await screen.findByRole("listbox", { name: "Search results" });
      const options = within(list).getAllByRole("option");
      expect(options.map((o) => o.textContent)).toEqual([
        "MauerparkParks · name",
        "Mauerstraße, BerlinPlace",
      ]);
      const search = calls.find((c) => c.url.startsWith("/pub/maps/city/search"));
      expect(search?.url).toBe("/pub/maps/city/search?q=Mauer");
      expect(search?.headers.authorization).toBe("Bearer token-1");
      expect(search?.credentials).toBe("omit");
      // The place search sends no credential.
      expect(calls.find((c) => c.url.startsWith("/pub/geocode"))?.headers.authorization).toBe(
        undefined,
      );

      fireEvent.mouseDown(options[0] as HTMLElement);
      expect(map.fitBounds).toHaveBeenCalledWith([13.4, 52.54, 13.41, 52.55], {
        padding: 60,
        maxZoom: 17,
      });
      await waitFor(() => expect(fake.popups).toHaveLength(1));
      const popup = fake.popups[0] as FakePopupT;
      expect(popup.content?.textContent).toContain("area_ha");
      expect(calls.find((c) => c.url.startsWith("/ogc/"))?.url).toBe(
        "/ogc/collections/parks/items/7?map=city",
      );
    });

    it("shows a hit as a click does, with the layer's field settings (D-158, D-159)", async () => {
      const [parks, ...others] = STYLE.metadata["karta:layers"];
      const configured = {
        ...parks,
        popupTitle: "name",
        fields: [
          {
            name: "area_ha",
            kind: "number",
            label: "Area",
            format: { decimals: 1, suffix: " ha" },
          },
          { name: "name", kind: "text", label: "Park", popup: false },
        ],
      };
      const body = {
        ...SEARCHABLE,
        metadata: { ...SEARCHABLE.metadata, "karta:layers": [configured, ...others] },
      };
      const { fetch } = fakeFetch({
        ...routes(),
        "GET /pub/maps/city/style.json": { status: 200, body },
        // GeoJSON carries the null that a tile leaves out.
        "GET /ogc/collections/parks/items/7": {
          status: 200,
          body: {
            type: "Feature",
            properties: { id: 7, name: "Mauerpark", area_ha: 8, note: null },
          },
        },
      });
      render(<ViewerApp location={at("/m/city")} fetch={fetch} />);
      const map = await createdMap();
      map.queryRenderedFeatures.mockReturnValue([
        {
          layer: { id: "karta:parks:fill" },
          properties: { id: 7, name: "Mauerpark", area_ha: "8" },
        },
      ]);
      map.fire("click", { point: { x: 1, y: 2 }, lngLat: { lng: 13, lat: 52 } });
      const clicked = (fake.popups[0] as FakePopupT).content;
      const number = new Intl.NumberFormat(undefined, { minimumFractionDigits: 1 }).format(8);
      expect(clicked?.querySelector(".karta-popup-title")?.textContent).toBe("Mauerpark");
      expect(clicked?.querySelector(".karta-popup-note")?.textContent).toBe("Parks");
      expect(clicked?.querySelector("dl")?.textContent).toBe(`Area${number} haid7`);

      await userEvent.type(
        screen.getByRole("combobox", { name: "Search features and places" }),
        "Mauer",
      );
      const list = await screen.findByRole("listbox", { name: "Search results" });
      const [option] = within(list).getAllByRole("option");
      expect(option).toHaveTextContent("Parks · Park");
      fireEvent.mouseDown(option as HTMLElement);
      await waitFor(() => expect(fake.popups).toHaveLength(2));
      expect((fake.popups[1] as FakePopupT).content?.innerHTML).toBe(clicked?.innerHTML);
    });

    it("flies to a place picked with the keyboard", async () => {
      const { fetch } = fakeFetch(routes());
      render(<ViewerApp location={at("/m/city", `#key=${KEY}`)} fetch={fetch} />);
      const map = await createdMap();
      const box = screen.getByRole("combobox");
      await userEvent.type(box, "Mauer");
      await screen.findByRole("listbox", { name: "Search results" });
      await userEvent.keyboard("{ArrowDown}{Enter}");
      expect(map.flyTo).toHaveBeenCalledWith({ center: [13.38, 52.51], zoom: 16 });
      expect(box).toHaveValue("Mauerstraße, Berlin");
    });

    it("has no search box when the map offers none", async () => {
      const { fetch } = fakeFetch({
        "GET /pub/maps/city/style.json": { status: 200, body: STYLE },
      });
      render(<ViewerApp location={at("/m/city")} fetch={fetch} />);
      await createdMap();
      expect(screen.queryByRole("combobox")).not.toBeInTheDocument();
    });
  });

  it("measures a distance and an area by clicks, instead of opening popups (D-136)", async () => {
    const { fetch } = fakeFetch({ "GET /pub/maps/city/style.json": { status: 200, body: STYLE } });
    render(<ViewerApp location={at("/m/city")} fetch={fetch} />);
    const map = await createdMap();
    act(() => map.fire("style.load"));
    // Those of the measurement, and of what the pointer is over.
    expect(map.addLayer).toHaveBeenCalledTimes(6);

    const tools = screen.getByRole("toolbar", { name: "Map tools" });
    await userEvent.click(within(tools).getByRole("button", { name: "Measure distance" }));
    expect(within(tools).getByRole("button", { name: "Measure distance" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    expect(map.canvas.style.cursor).toBe("crosshair");
    const click = (lng: number, lat: number) =>
      act(() => map.fire("click", { point: { x: 0, y: 0 }, lngLat: { lng, lat } }));
    // One degree of latitude: about 111.2 km.
    click(13, 52);
    click(13, 53);
    const readout = screen.getByRole("region", { name: "Distance" });
    expect(readout).toHaveTextContent("111.2 km");
    expect(fake.popups).toHaveLength(0);
    expect(map.queryRenderedFeatures).not.toHaveBeenCalled();

    const prevent = vi.fn();
    act(() => map.fire("dblclick", { preventDefault: prevent }));
    expect(prevent).toHaveBeenCalled();
    expect(readout).toHaveTextContent("Click to start again");

    await userEvent.click(within(tools).getByRole("button", { name: "Measure area" }));
    click(0, 0);
    click(0.01, 0);
    // Two points are no area yet.
    expect(screen.queryByRole("button", { name: "Finish" })).toBeNull();
    click(0.01, 0.01);
    expect(screen.getByRole("region", { name: "Area" })).toHaveTextContent(
      "61.82 ha · perimeter 3.80 km",
    );
    // A phone has no Enter.
    await userEvent.click(screen.getByRole("button", { name: "Finish" }));
    expect(screen.getByRole("region", { name: "Area" })).toHaveTextContent("Click to start again");
    expect(screen.queryByRole("button", { name: "Finish" })).toBeNull();
    await userEvent.keyboard("{Escape}");
    expect(screen.getByRole("region", { name: "Area" })).toHaveTextContent("Click the map");

    await userEvent.click(screen.getByRole("button", { name: "Stop measuring" }));
    expect(screen.queryByRole("region", { name: "Area" })).not.toBeInTheDocument();
    expect(map.canvas.style.cursor).toBe("");
  });

  describe("the legend (D-160)", () => {
    const pairs = Array.from({ length: 14 }, (_, i) => [i, "#ff0000"]).flat();
    const [background, fill, line, roads] = STYLE.layers;
    const [parksMeta, roadsMeta] = STYLE.metadata["karta:layers"];
    const LEGEND = {
      ...STYLE,
      layers: [
        background,
        { ...fill, paint: { "fill-color": ["match", ["get", "k"], ...pairs, "#cccccc"] } },
        { ...line, layout: { visibility: "none" } },
        { ...roads, layout: { visibility: "none" }, paint: { "line-color": "#0000ff" } },
      ],
      metadata: {
        ...STYLE.metadata,
        "karta:layers": [{ ...parksMeta, legend: { labels: { "value:1": "One" } } }, roadsMeta],
      },
    };
    const open = async (style: unknown = LEGEND, search = "") => {
      const { fetch } = fakeFetch({
        "GET /pub/maps/city/style.json": { status: 200, body: style },
      });
      render(<ViewerApp location={at("/m/city", "", search)} fetch={fetch} />);
      return createdMap();
    };
    const pngButton = () => screen.getByRole("button", { name: "Download PNG" });

    beforeEach(() => downloadPng.mockClear());

    it("is under its layer, hidden with it, and cut when long", async () => {
      const map = await open();
      const list = screen.getByRole("group", { name: "Layers" });
      expect(within(list).getByText("One")).toBeInTheDocument();
      expect(within(list).getAllByRole("listitem")).toHaveLength(12);
      await userEvent.click(within(list).getByRole("button", { name: "Show all 15" }));
      expect(within(list).getAllByRole("listitem")).toHaveLength(15);
      await userEvent.click(screen.getByRole("checkbox", { name: "Parks" }));
      expect(within(list).queryByRole("listitem")).not.toBeInTheDocument();
      // One colour: a swatch in the label, which keeps its name.
      const label = screen.getByRole("checkbox", { name: "Roads" }).closest("label");
      expect(label?.querySelector("svg line[stroke='#0000ff']")).not.toBeNull();
      // The style layer that its style leaves out is not switched on.
      act(() => map.fire("style.load"));
      expect(map.setLayoutProperty.mock.calls.map(([id]) => id)).not.toContain("karta:parks:line");
    });

    it("asks whether the picture gets it, and gives the focus back", async () => {
      await open();
      await userEvent.click(pngButton());
      const dialog = screen.getByRole("dialog", { name: "Download PNG" });
      const choice = within(dialog).getByRole("checkbox", { name: "Include the legend" });
      expect(choice).toBeChecked();
      expect(choice).toHaveFocus();
      await userEvent.keyboard("{Escape}");
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
      expect(pngButton()).toHaveFocus();
      expect(downloadPng).not.toHaveBeenCalled();

      // With the focus back on its button, Escape closes the choice and nothing else.
      const measurement = vi.fn();
      document.addEventListener("keydown", measurement);
      await userEvent.keyboard("{Enter}");
      act(() => pngButton().focus());
      expect(screen.getByRole("dialog")).toBeInTheDocument();
      measurement.mockClear();
      await userEvent.keyboard("{Escape}");
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
      expect(measurement).not.toHaveBeenCalled();
      document.removeEventListener("keydown", measurement);

      await userEvent.keyboard("{Enter}");
      await userEvent.click(screen.getByRole("button", { name: "Download" }));
      expect(pngButton()).toHaveFocus();
      expect(downloadPng.mock.calls[0]?.[3]).toMatchObject([{ title: "Parks" }]);

      await userEvent.click(pngButton());
      await userEvent.click(screen.getByRole("checkbox", { name: "Include the legend" }));
      await userEvent.click(screen.getByRole("button", { name: "Download" }));
      expect(downloadPng.mock.calls[1]?.[3]).toEqual([]);

      await userEvent.click(pngButton());
      await userEvent.click(document.body);
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    });

    it("says what to try when the picture can't be made, without guessing at a cause", async () => {
      await open();
      downloadPng.mockRejectedValueOnce(new Error("Out of memory"));
      await userEvent.click(pngButton());
      await userEvent.click(screen.getByRole("button", { name: "Download" }));
      expect(
        await screen.findByText(
          "The image could not be made. Make the window smaller, or try another browser.",
        ),
      ).toBeInTheDocument();
    });

    it("downloads at once when no visible layer has a legend", async () => {
      await open();
      await userEvent.click(screen.getByRole("checkbox", { name: "Parks" }));
      await userEvent.click(pngButton());
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
      expect(downloadPng.mock.calls[0]?.[3]).toEqual([]);
    });
  });

  it("hides the description and collapses the layers in embed mode", async () => {
    const { fetch } = fakeFetch({ "GET /pub/maps/city/style.json": { status: 200, body: STYLE } });
    render(<ViewerApp location={at("/m/city", "", "?embed=1")} fetch={fetch} />);
    await createdMap();
    expect(screen.getByRole("heading", { level: 1, name: "City parks" })).toBeInTheDocument();
    expect(screen.queryByText("Every park in the city.")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Layers" })).toHaveAttribute(
      "aria-expanded",
      "false",
    );
  });
});
