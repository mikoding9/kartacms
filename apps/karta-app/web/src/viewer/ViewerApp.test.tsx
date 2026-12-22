import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

type Handler = (event: Record<string, unknown>) => void;

const fake = vi.hoisted(() => ({ maps: [] as unknown[], popups: [] as unknown[] }));

vi.mock("maplibre-gl", () => {
  class FakeMap {
    options: Record<string, unknown>;
    handlers = new Map<string, Handler[]>();
    setLayoutProperty = vi.fn();
    queryRenderedFeatures = vi.fn((): unknown[] => []);
    easeTo = vi.fn();
    fitBounds = vi.fn();
    addControl = vi.fn();
    remove = vi.fn();
    getSource = vi.fn();
    constructor(options: Record<string, unknown>) {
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
    constructor(options: unknown) {
      this.options = options;
      fake.popups.push(this);
    }
    setLngLat() {
      return this;
    }
    setDOMContent(content: HTMLElement) {
      this.content = content;
      return this;
    }
    addTo() {
      return this;
    }
    remove() {
      this.removed = true;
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

const { ViewerApp } = await import("./ViewerApp.tsx");

interface FakeMapT {
  options: {
    style: unknown;
    transformRequest: (
      url: string,
    ) => { url: string; headers?: Record<string, string> } | undefined;
  };
  setLayoutProperty: ReturnType<typeof vi.fn>;
  queryRenderedFeatures: ReturnType<typeof vi.fn>;
  easeTo: ReturnType<typeof vi.fn>;
  fire: (type: string, event?: Record<string, unknown>) => void;
}
interface FakePopupT {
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
      headers: (init.headers ?? {}) as Record<string, string>,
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

  it("opens a private map shared with the signed-in user's role with a session token (D-133)", async () => {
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
      "POST /api/tile-tokens": { status: 401, body: { error: "invalid_key" } },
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
    await userEvent.click(screen.getByRole("button", { name: "Hide description" }));
    expect(screen.queryByText("Every park in the city.")).not.toBeVisible();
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
