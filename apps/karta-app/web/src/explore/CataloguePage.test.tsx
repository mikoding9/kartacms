import { cleanup, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { renderAt, type StubRequest, stubFetch } from "../test/utils.tsx";
import { chooseOption } from "../ui/testing.ts";
import type { CatalogueItem, CatalogueLook, CataloguePage } from "./api.ts";
import { ExploreRoutes } from "./ExploreApp.tsx";
import { DEFAULT_LOOK, LookProvider, lookOfPage } from "./look.ts";

afterEach(() => {
  vi.unstubAllGlobals();
});

const MAP: CatalogueItem = {
  type: "map",
  slug: "city-parks",
  title: "City parks",
  description: "Every park in the city, with playgrounds.",
  keywords: ["parks", "green", "leisure", "city", "nature"],
  updatedAt: "2026-12-20T10:00:00Z",
  thumbnailUrl: "/pub/thumbnails/aaaa",
  url: "/m/city-parks",
};

const LAYER: CatalogueItem = {
  type: "layer",
  slug: "rivers",
  title: "Rivers",
  description: null,
  keywords: [],
  updatedAt: "2026-11-02T10:00:00Z",
  thumbnailUrl: null,
  url: "/explore/layers/rivers",
  layer: { kind: "vector", geometryType: "MultiLineString", sourceType: "upload" },
};

function answer(overrides: Partial<CataloguePage> = {}): CataloguePage {
  return {
    title: "Open data of Springfield",
    intro: "Maps and data from the city.",
    total: 2,
    items: [MAP, LAYER],
    keywords: [
      { keyword: "parks", count: 4 },
      { keyword: "water", count: 2 },
    ],
    counts: { maps: 1, layers: 1 },
    look: DEFAULT_LOOK,
    about: null,
    featured: [],
    ...overrides,
  };
}

const query = (request: StubRequest) => new URL(request.url, "http://localhost").searchParams;
const catalogueCalls = (calls: StubRequest[]) =>
  calls.filter((call) => call.path === "/pub/catalogue");
const lastQuery = (calls: StubRequest[]) => query(catalogueCalls(calls).at(-1) as StubRequest);

describe("featured, About and links (D-200)", () => {
  const text = "Ask [us](https://city.example/ask).\n<b>Free</b>";
  const show = (path = "/explore", look: Partial<CatalogueLook> = {}) => {
    stubFetch({
      "GET /pub/catalogue": ({ url }: StubRequest) =>
        url.includes("q=")
          ? { body: answer({ items: [LAYER] }) }
          : { body: answer({ about: text, featured: [LAYER, MAP] }) },
    });
    return renderAt(
      path,
      <LookProvider value={{ ...DEFAULT_LOOK, ...look }}>
        <ExploreRoutes />
      </LookProvider>,
    );
  };

  it("frames the list with them, and leaves them out of a search", async () => {
    show();
    const featured = await screen.findByRole("region", { name: "Featured" });
    expect(
      within(featured)
        .getAllByRole("heading", { level: 3 })
        .map((title) => title.textContent),
    ).toEqual(["Rivers", "City parks"]);
    const about = screen.getByRole("region", { name: "About" });
    expect(await within(about).findByRole("link", { name: "us" })).toHaveAttribute(
      "href",
      "https://city.example/ask",
    );
    // HTML is text, and the line break stays.
    expect(about).toHaveTextContent("<b>Free</b>");
    expect(about.querySelector("br")).not.toBeNull();

    await userEvent.type(screen.getByRole("searchbox"), "river");
    await waitFor(() => expect(screen.queryByRole("region", { name: "Featured" })).toBeNull());
    expect(screen.queryByRole("region", { name: "About" })).toBeNull();
  });

  it("has the owner's links at the top, in a menu for phones, and at the bottom", async () => {
    show("/explore", {
      headerLinks: [{ label: "City", url: "https://city.example/" }],
      footerLinks: [{ label: "Contact", url: "mailto:gis@city.example" }],
      signIn: false,
    });
    const site = screen.getByRole("navigation", { name: "Site" });
    expect(within(site).getByRole("link", { name: "City" })).toHaveAttribute(
      "href",
      "https://city.example/",
    );
    expect(within(site).queryByRole("link", { name: "Sign in" })).toBeNull();
    const bottom = screen.getByRole("navigation", { name: "Links" });
    expect(within(bottom).getByRole("link", { name: "Contact" })).toHaveAttribute(
      "href",
      "mailto:gis@city.example",
    );
    await userEvent.click(within(site).getByRole("button", { name: "More links" }));
    const items = await screen.findAllByRole("menuitem");
    expect(items.map((item) => item.textContent)).toEqual(["Explore", "City"]);
  });

  it("has no menu and no extra footer without links", async () => {
    show();
    expect(screen.getByRole("link", { name: "Sign in" })).toHaveAttribute("href", "/login");
    expect(screen.queryByRole("button", { name: "More links" })).toBeNull();
    expect(screen.queryByRole("navigation", { name: "Links" })).toBeNull();
  });

  it("shows a description's first line on a card, without marks (D-201)", async () => {
    stubFetch({
      "GET /pub/catalogue": {
        body: answer({ items: [{ ...MAP, description: "## All **parks**\n\n- one" }] }),
      },
    });
    renderAt("/explore", <ExploreRoutes />);
    expect(await screen.findByText("All parks")).toBeInTheDocument();
  });
});

describe("the owner's look (D-199)", () => {
  const show = (look: Partial<CatalogueLook>) => {
    stubFetch({ "GET /pub/catalogue": { body: answer() } });
    return renderAt(
      "/explore",
      <LookProvider value={{ ...DEFAULT_LOOK, ...look }}>
        <ExploreRoutes />
      </LookProvider>,
    );
  };

  it("has Karta's logo and painting without one, and no colours of its own", async () => {
    show({});
    expect(screen.getAllByRole("img", { name: "Karta: explore" })[0]).toBeInTheDocument();
    expect(screen.getByTestId("explore-art")).toBeInTheDocument();
    expect(document.body.innerHTML).not.toContain("--color-primary-600");
  });

  it("shows the name, or the logo with the name for screen readers", async () => {
    show({ name: "Springfield" });
    expect(screen.getByRole("link", { name: "Springfield" })).toHaveAttribute("href", "/explore");
    await waitFor(() => expect(document.title).toBe("Open data of Springfield · Springfield"));
    cleanup();
    show({ name: "Springfield", logoUrl: "/logo.png", accent: "#0b5cad" });
    const logos = screen.getAllByRole("img", { name: "Springfield" });
    // One for each theme; without a second logo, the same.
    expect(logos.map((logo) => logo.getAttribute("src"))).toEqual(["/logo.png", "/logo.png"]);
    expect(document.body.innerHTML).toContain("--color-primary-600:#0b5cad");
  });

  it("puts the picture behind the heading, or only the colour", () => {
    show({ hero: "picture", heroUrl: "/hero.webp", heroShade: 70 });
    expect(screen.getByTestId("explore-picture")).toHaveAttribute("src", "/hero.webp");
    expect(screen.queryByTestId("explore-art")).toBeNull();
    cleanup();
    show({ hero: "plain" });
    expect(screen.queryByTestId("explore-picture")).toBeNull();
    expect(screen.queryByTestId("explore-art")).toBeNull();
  });

  it("reads the look from the page's head, and nothing from a broken one", () => {
    const page = document.implementation.createHTMLDocument();
    expect(lookOfPage(page)).toBeNull();
    page.head.innerHTML = '<meta name="karta:look" content="{&quot;name&quot;:&quot;City&quot;}">';
    expect(lookOfPage(page)).toEqual({ ...DEFAULT_LOOK, name: "City" });
    page.head.innerHTML = '<meta name="karta:look" content="{">';
    expect(lookOfPage(page)).toBeNull();
  });
});

describe("/explore", () => {
  it("shows the title, the intro and a card per item", async () => {
    stubFetch({ "GET /pub/catalogue": { body: answer() } });
    renderAt("/explore", <ExploreRoutes />);

    expect(
      await screen.findByRole("heading", { level: 1, name: "Open data of Springfield" }),
    ).toBeInTheDocument();
    expect(screen.getByText("Maps and data from the city.")).toBeInTheDocument();
    expect(screen.getByText("2 results")).toBeInTheDocument();

    const mapCard = screen.getByRole("link", { name: "City parks" }).closest("article");
    if (!mapCard) throw new Error("no card");
    expect(screen.getByRole("link", { name: "City parks" })).toHaveAttribute(
      "href",
      "/m/city-parks",
    );
    expect(within(mapCard).getByText("Map")).toBeInTheDocument();
    expect(
      within(mapCard).getByText("Every park in the city, with playgrounds."),
    ).toBeInTheDocument();
    expect(within(mapCard).getByText(/^Updated/)).toBeInTheDocument();
    expect(within(mapCard).getByRole("button", { name: "parks" })).toBeInTheDocument();
    expect(within(mapCard).getByText("+2")).toBeInTheDocument();
    expect(mapCard.querySelector("img")).toHaveAttribute("src", "/pub/thumbnails/aaaa");

    const layerCard = screen.getByRole("link", { name: "Rivers" }).closest("article");
    if (!layerCard) throw new Error("no card");
    expect(screen.getByRole("link", { name: "Rivers" })).toHaveAttribute(
      "href",
      "/explore/layers/rivers",
    );
    expect(within(layerCard).getByText("Vector layer")).toBeInTheDocument();
    expect(within(layerCard).getByText("Lines")).toBeInTheDocument();
    expect(within(layerCard).getByTestId("thumbnail-placeholder")).toBeInTheDocument();
    expect(document.title).toBe("Open data of Springfield");
  });

  it("sends the filters from the URL with the first request", async () => {
    const { calls } = stubFetch({ "GET /pub/catalogue": { body: answer() } });
    renderAt("/explore?q=parks&type=layer&keyword=water&sort=title", <ExploreRoutes />);
    await screen.findByText("Rivers");
    const sent = lastQuery(calls);
    expect(sent.get("q")).toBe("parks");
    expect(sent.get("type")).toBe("layer");
    expect(sent.get("keyword")).toBe("water");
    expect(sent.get("sort")).toBe("title");
    expect(sent.get("limit")).toBe("24");
    expect(screen.getByRole("searchbox", { name: "Search maps and layers" })).toHaveValue("parks");
    expect(screen.getByRole("button", { name: "Layers" })).toHaveAttribute("aria-pressed", "true");
  });

  it("searches as you type, after a pause, and keeps the search in the URL", async () => {
    const user = userEvent.setup();
    const { calls } = stubFetch({ "GET /pub/catalogue": { body: answer() } });
    const { current } = renderAt("/explore", <ExploreRoutes />);
    await screen.findByText("Rivers");

    await user.type(screen.getByRole("searchbox", { name: "Search maps and layers" }), "river");
    await waitFor(() => expect(current()).toBe("/explore?q=river"));
    await waitFor(() => expect(lastQuery(calls).get("q")).toBe("river"));
    // One search for the whole word, not one per keystroke.
    expect(catalogueCalls(calls).filter((call) => query(call).has("q"))).toHaveLength(1);
  });

  it("switches between maps, layers and all", async () => {
    const user = userEvent.setup();
    const { calls } = stubFetch({ "GET /pub/catalogue": { body: answer() } });
    const { current } = renderAt("/explore", <ExploreRoutes />);
    await screen.findByText("Rivers");

    await user.click(screen.getByRole("button", { name: "Maps" }));
    expect(current()).toBe("/explore?type=map");
    await waitFor(() => expect(lastQuery(calls).get("type")).toBe("map"));

    await user.click(screen.getByRole("button", { name: "All" }));
    expect(current()).toBe("/explore");
  });

  it("filters by a keyword chip, and a second click removes it", async () => {
    const user = userEvent.setup();
    const { calls } = stubFetch({ "GET /pub/catalogue": { body: answer() } });
    const { current } = renderAt("/explore", <ExploreRoutes />);
    await screen.findByText("Rivers");

    const filters = screen.getByRole("group", { name: "Keywords" });
    await user.click(within(filters).getByRole("button", { name: /water/ }));
    expect(current()).toBe("/explore?keyword=water");
    await waitFor(() => expect(lastQuery(calls).get("keyword")).toBe("water"));

    await user.click(
      await within(screen.getByRole("group", { name: "Keywords" })).findByRole("button", {
        name: /water/,
        pressed: true,
      }),
    );
    expect(current()).toBe("/explore");
  });

  it("filters by a keyword on a card", async () => {
    const user = userEvent.setup();
    stubFetch({ "GET /pub/catalogue": { body: answer() } });
    const { current } = renderAt("/explore", <ExploreRoutes />);
    await screen.findByText("Rivers");
    await user.click(screen.getByRole("button", { name: "leisure" }));
    expect(current()).toBe("/explore?keyword=leisure");
  });

  it("changes the sort order", async () => {
    const { calls } = stubFetch({ "GET /pub/catalogue": { body: answer() } });
    const { current } = renderAt("/explore", <ExploreRoutes />);
    await screen.findByText("Rivers");
    await chooseOption(screen.getByRole("combobox", { name: "Sort by" }), "Title (A to Z)");
    expect(current()).toBe("/explore?sort=title");
    await waitFor(() => expect(lastQuery(calls).get("sort")).toBe("title"));
  });

  it("loads more results", async () => {
    const user = userEvent.setup();
    const many = Array.from({ length: 30 }, (_, index) => ({
      ...LAYER,
      slug: `layer-${index}`,
      title: `Layer ${index}`,
      url: `/explore/layers/layer-${index}`,
    }));
    const { calls } = stubFetch({
      "GET /pub/catalogue": (request) => {
        const offset = Number(query(request).get("offset") ?? 0);
        return { body: answer({ total: 30, items: many.slice(offset, offset + 24) }) };
      },
    });
    renderAt("/explore", <ExploreRoutes />);
    await screen.findByText("Layer 0");
    expect(screen.getByText("Showing 24 of 30")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Load more" }));
    expect(await screen.findByText("Layer 29")).toBeInTheDocument();
    expect(lastQuery(calls).get("offset")).toBe("24");
    expect(screen.getByText("Showing 30 of 30")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Load more" })).not.toBeInTheDocument();
  });

  it("says when nothing matches, and clears the filters", async () => {
    const user = userEvent.setup();
    stubFetch({
      "GET /pub/catalogue": (request) =>
        query(request).has("q") ? { body: answer({ total: 0, items: [] }) } : { body: answer() },
    });
    const { current } = renderAt("/explore?q=zebra&type=map&sort=title", <ExploreRoutes />);
    expect(await screen.findByText("Nothing matches “zebra”.")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Clear filters" }));
    expect(current()).toBe("/explore?sort=title");
    expect(await screen.findByText("Rivers")).toBeInTheDocument();
    expect(screen.getByRole("searchbox", { name: "Search maps and layers" })).toHaveValue("");
  });

  it("says when nothing is listed yet", async () => {
    stubFetch({
      "GET /pub/catalogue": { body: answer({ total: 0, items: [], keywords: [] }) },
    });
    renderAt("/explore", <ExploreRoutes />);
    expect(await screen.findByText("Nothing is listed yet.")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Clear filters" })).not.toBeInTheDocument();
  });

  it("shows a loading state first", async () => {
    stubFetch({ "GET /pub/catalogue": { body: answer() } });
    renderAt("/explore", <ExploreRoutes />);
    expect(screen.getByRole("status")).toHaveTextContent("Loading…");
    await screen.findByText("Rivers");
  });

  it("says when the catalogue is off", async () => {
    stubFetch({
      "GET /pub/catalogue": {
        status: 404,
        body: { error: "catalogue_off", message: "The catalogue is off." },
      },
    });
    renderAt("/explore", <ExploreRoutes />);
    expect(
      await screen.findByRole("heading", { name: "This catalogue is not available." }),
    ).toBeInTheDocument();
    expect(screen.queryByRole("searchbox")).not.toBeInTheDocument();
  });

  it("offers to try again when the catalogue cannot be loaded", async () => {
    const user = userEvent.setup();
    let fail = true;
    stubFetch({
      "GET /pub/catalogue": () => (fail ? "network" : { body: answer() }),
    });
    renderAt("/explore", <ExploreRoutes />);
    expect(await screen.findByText("The catalogue could not be loaded.")).toBeInTheDocument();
    fail = false;
    await user.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByText("Rivers")).toBeInTheDocument();
  });
});

describe("/explore, D-150", () => {
  afterEach(() => {
    localStorage.clear();
    sessionStorage.clear();
    document.documentElement.classList.remove("dark");
  });

  it("counts every listed map and layer on the painting", async () => {
    stubFetch({ "GET /pub/catalogue": { body: answer({ counts: { maps: 1, layers: 12 } }) } });
    renderAt("/explore", <ExploreRoutes />);
    expect(await screen.findByText("1 map · 12 layers")).toBeInTheDocument();
    expect(screen.getByTestId("explore-art")).toHaveAttribute("aria-hidden", "true");
  });

  it("switches to the list view and keeps it for the next visit", async () => {
    const user = userEvent.setup();
    stubFetch({ "GET /pub/catalogue": { body: answer() } });
    const { unmount } = renderAt("/explore", <ExploreRoutes />);
    await screen.findByText("Rivers");
    expect(screen.getByRole("button", { name: "Grid view" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );

    await user.click(screen.getByRole("button", { name: "List view" }));
    expect(screen.getByRole("button", { name: "List view" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    expect(screen.getByRole("link", { name: "Rivers" })).toHaveAttribute(
      "href",
      "/explore/layers/rivers",
    );
    unmount();

    renderAt("/explore", <ExploreRoutes />);
    await screen.findByText("Rivers");
    expect(screen.getByRole("button", { name: "List view" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
  });

  it("remembers the search for the layer page's breadcrumbs", async () => {
    stubFetch({ "GET /pub/catalogue": { body: answer() } });
    renderAt("/explore?q=river&type=layer", <ExploreRoutes />);
    await screen.findByText("Rivers");
    expect(sessionStorage.getItem("karta.explore.search")).toBe("q=river&type=layer");
  });

  it("suggests keywords when nothing matches", async () => {
    const user = userEvent.setup();
    stubFetch({
      "GET /pub/catalogue": (request) =>
        query(request).has("q") ? { body: answer({ total: 0, items: [] }) } : { body: answer() },
    });
    const { current } = renderAt("/explore?q=zebra", <ExploreRoutes />);
    await screen.findByText("Nothing matches “zebra”.");
    await user.click(screen.getByRole("button", { name: "water" }));
    expect(current()).toBe("/explore?keyword=water");
  });

  it("chooses the theme from the top bar, as the admin panel does", async () => {
    const user = userEvent.setup();
    stubFetch({ "GET /pub/catalogue": { body: answer() } });
    renderAt("/explore", <ExploreRoutes />);
    await user.click(await screen.findByRole("button", { name: "Theme" }));
    await user.click(await screen.findByRole("menuitemradio", { name: "Dark" }));
    expect(JSON.parse(localStorage.getItem("karta.theme") ?? "{}").state.choice).toBe("dark");
  });

  it("links to sign-in and, in the footer, to the APIs with the version", async () => {
    stubFetch({
      "GET /pub/catalogue": { body: answer() },
      "GET /api/health": { body: { status: "ok", version: "9.9.9" } },
    });
    renderAt("/explore", <ExploreRoutes />);
    expect(await screen.findByRole("link", { name: "Sign in" })).toHaveAttribute("href", "/login");
    const developers = screen.getByRole("navigation", { name: "For developers" });
    expect(within(developers).getByRole("link", { name: "OGC API" })).toHaveAttribute(
      "href",
      "/ogc",
    );
    expect(await screen.findByText(/9\.9\.9/)).toBeInTheDocument();
  });
});
