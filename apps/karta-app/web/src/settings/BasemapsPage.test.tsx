import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Basemap } from "../api/types.ts";
import { renderAt, type StubRoutes, stubFetch } from "../test/utils.tsx";
import { BasemapsPage, hasQuery, shortUrl } from "./BasemapsPage.tsx";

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

/** The preview: a map that is drawn at once, and says where it is. */
const preview = vi.hoisted(() => ({ move: () => {}, picture: true }));
vi.mock("../basemaps/BasemapPreview.tsx", async () => {
  const { useEffect } = await import("react");
  return {
    default: ({
      url,
      onMap,
      onMoved,
    }: {
      url: string;
      onMap: (map: unknown) => void;
      onMoved: () => void;
    }) => {
      useEffect(() => {
        onMap({ loaded: () => true });
        preview.move = onMoved;
        return () => onMap(null);
      }, [onMap, onMoved]);
      return <p>Map of {url}</p>;
    },
  };
});
vi.mock("../map/thumbnail.ts", async (original) => ({
  ...(await original<object>()),
  captureMap: async () => {
    if (!preview.picture) throw new Error("The map did not draw in time.");
    return new Blob(["picture"], { type: "image/webp" });
  },
}));

beforeEach(() => {
  preview.picture = true;
  user.canAdminister = true;
});
afterEach(() => {
  vi.unstubAllGlobals();
});

const LIBERTY: Basemap = {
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
};
const OSM: Basemap = {
  id: "bm-osm",
  name: "OSM",
  type: "raster_tiles",
  url: "https://tile.openstreetmap.org/{z}/{x}/{y}.png",
  attribution: "© OpenStreetMap contributors",
  isDefault: false,
  usedBy: 2,
  thumbnailUrl: null,
  createdAt: "",
  updatedAt: "",
};

function renderPage(routes: StubRoutes = {}) {
  const stub = stubFetch({
    "GET /api/basemaps": { body: { basemaps: [LIBERTY, OSM] } },
    ...routes,
  });
  return { ...stub, ...renderAt("/assets/basemaps", <BasemapsPage />) };
}

const card = (name: string) => screen.findByRole("listitem", { name });
const choose = async (name: string, item: string) => {
  await userEvent.click(await screen.findByRole("button", { name: `Actions for ${name}` }));
  await userEvent.click(await screen.findByRole("menuitem", { name: item }));
};
const pictures = (calls: { method: string; path: string }[]) =>
  calls.filter((call) => call.method === "PUT").map((call) => call.path);

describe("BasemapsPage", () => {
  it("shows a card with a picture for each basemap (D-198)", async () => {
    const drawn = { ...OSM, id: "bm-2", name: "Drawn", thumbnailUrl: "/api/basemaps/bm-2/t?v=1" };
    renderPage({ "GET /api/basemaps": { body: { basemaps: [LIBERTY, OSM, drawn] } } });
    const liberty = await card("Liberty");
    expect(within(liberty).getByText("Default")).toBeInTheDocument();
    expect(within(liberty).getByText("Vector style · Used by no maps")).toBeInTheDocument();
    // One that every install starts with has a bundled picture.
    expect(liberty.querySelector("img")?.getAttribute("src")).toMatch(/liberty.*webp/);
    const osm = await card("OSM");
    expect(within(osm).getByText("Raster tiles · Used by 2 maps")).toBeInTheDocument();
    expect(within(osm).getByText("tile.openstreetmap.org/{z}/{x}/{y}.png")).toBeInTheDocument();
    expect(within(osm).getByTestId("basemap-placeholder")).toBeInTheDocument();
    expect((await card("Drawn")).querySelector("img")).toHaveAttribute("src", drawn.thumbnailUrl);
    // Few enough to see at once.
    expect(screen.queryByRole("searchbox")).toBeNull();

    // The default stays, and says why.
    await userEvent.click(screen.getByRole("button", { name: "Actions for Liberty" }));
    const remove = await screen.findByRole("menuitem", { name: /^Delete/ });
    expect(remove).toHaveAttribute("aria-disabled", "true");
    expect(remove).toHaveTextContent("Make another basemap the default first.");
    expect(screen.queryByRole("menuitem", { name: "Make default" })).toBeNull();
  });

  it("has a search once there are many", async () => {
    const many = Array.from({ length: 9 }, (_, i) => ({ ...OSM, id: `b${i}`, name: `Map ${i}` }));
    renderPage({ "GET /api/basemaps": { body: { basemaps: many } } });
    await card("Map 3");
    await userEvent.type(screen.getByRole("searchbox"), "map 3{Enter}");
    await waitFor(() => expect(screen.getAllByRole("listitem")).toHaveLength(1));
    await userEvent.type(screen.getByRole("searchbox"), "x{Enter}");
    expect(await screen.findByText("No basemap matches “map 3x”.")).toBeInTheDocument();
  });

  it("adds a basemap after a preview that fills the name", async () => {
    let basemaps = [LIBERTY, OSM];
    const { calls } = renderPage({
      "GET /api/basemaps": () => ({ body: { basemaps } }),
      "POST /api/basemaps/check": { body: { ok: true, name: "Positron" } },
      "POST /api/basemaps": ({ body }) => {
        const created = { ...LIBERTY, ...(body as object), id: "bm-new", isDefault: false };
        basemaps = [...basemaps, created as Basemap];
        return { status: 201, body: { basemap: created } };
      },
    });
    await userEvent.click(await screen.findByRole("button", { name: "Add basemap" }));
    const dialog = await screen.findByRole("dialog", { name: "Add basemap" });
    await userEvent.type(
      within(dialog).getByLabelText("URL"),
      "https://tiles.openfreemap.org/styles/positron",
    );
    await userEvent.click(within(dialog).getByRole("button", { name: "Preview" }));
    expect(await within(dialog).findByText("Reachable: “Positron”.")).toBeInTheDocument();
    expect(await within(dialog).findByText(/^Map of .*positron$/)).toBeInTheDocument();
    expect(within(dialog).getByLabelText("Name")).toHaveValue("Positron");
    await userEvent.click(within(dialog).getByRole("button", { name: "Add basemap" }));
    expect(await screen.findByText("Positron was added.")).toBeInTheDocument();
    expect(calls.find((call) => call.path === "/api/basemaps/check")?.body).toEqual({
      type: "vector_style",
      url: "https://tiles.openfreemap.org/styles/positron",
    });
    expect(
      calls.find((call) => call.method === "POST" && call.path === "/api/basemaps")?.body,
    ).toEqual({
      name: "Positron",
      type: "vector_style",
      url: "https://tiles.openfreemap.org/styles/positron",
      attribution: null,
    });
    // This address has a bundled picture.
    expect(pictures(calls)).toEqual([]);
  });

  it("takes the picture without a preview too, and saves without one if it must", async () => {
    const made = { ...OSM, id: "bm-new", name: "Topo", url: "https://t.example/style.json" };
    const { calls } = renderPage({
      "POST /api/basemaps": { status: 201, body: { basemap: made } },
      "PUT /api/basemaps/bm-new/thumbnail": { body: { thumbnailUrl: "/t" } },
    });
    const add = async () => {
      await userEvent.click(await screen.findByRole("button", { name: "Add basemap" }));
      const dialog = await screen.findByRole("dialog", { name: "Add basemap" });
      await userEvent.type(within(dialog).getByLabelText("Name"), "Topo");
      await userEvent.type(within(dialog).getByLabelText("URL"), "https://t.example/style.json");
      await userEvent.click(within(dialog).getByRole("button", { name: "Add basemap" }));
      await waitFor(() => expect(dialog).not.toBeInTheDocument());
    };
    await add();
    expect(pictures(calls)).toEqual(["/api/basemaps/bm-new/thumbnail"]);
    preview.picture = false;
    await add();
    expect(pictures(calls)).toHaveLength(1);
    expect((await screen.findAllByText("Topo was added.")).length).toBeGreaterThan(0);
  });

  it("takes a new picture of a basemap that has one only from a chosen view", async () => {
    const drawn = { ...OSM, thumbnailUrl: "/api/basemaps/bm-osm/thumbnail?v=1" };
    const { calls } = renderPage({
      "GET /api/basemaps": { body: { basemaps: [drawn] } },
      "PUT /api/basemaps/bm-osm/thumbnail": { body: { thumbnailUrl: "/t" } },
    });
    for (const moves of [false, true]) {
      await choose("OSM", "Edit");
      const dialog = await screen.findByRole("dialog", { name: "Edit OSM" });
      await within(dialog).findByText(/^Map of /);
      if (moves) preview.move();
      await userEvent.click(within(dialog).getByRole("button", { name: "Save" }));
      await waitFor(() => expect(dialog).not.toBeInTheDocument());
      expect(pictures(calls)).toHaveLength(moves ? 1 : 0);
    }
    expect(calls.some((call) => call.method === "PATCH")).toBe(false);
  });

  it("shows why a URL was refused", async () => {
    renderPage({
      "POST /api/basemaps/check": {
        status: 422,
        body: { error: "basemap_unreachable", message: "The URL did not answer." },
      },
    });
    await userEvent.click(await screen.findByRole("button", { name: "Add basemap" }));
    const dialog = await screen.findByRole("dialog", { name: "Add basemap" });
    await userEvent.type(within(dialog).getByLabelText("URL"), "https://example.org/style.json");
    await userEvent.click(within(dialog).getByRole("button", { name: "Preview" }));
    expect(await within(dialog).findByText("The URL did not answer.")).toBeInTheDocument();
  });

  it("says that a key in the URL is public", async () => {
    renderPage();
    await userEvent.click(await screen.findByRole("button", { name: "Add basemap" }));
    const dialog = await screen.findByRole("dialog", { name: "Add basemap" });
    const url = within(dialog).getByLabelText("URL");
    await userEvent.type(url, "https://api.maptiler.com/maps/streets/style.json");
    expect(within(dialog).queryByText("A key in this URL is public")).not.toBeInTheDocument();
    await userEvent.type(url, "?key=abc");
    expect(within(dialog).getByText("A key in this URL is public")).toBeInTheDocument();
  });

  it("edits only the changed fields", async () => {
    const { calls } = renderPage({
      "PATCH /api/basemaps/bm-osm": ({ body }) => ({
        body: { basemap: { ...OSM, ...(body as object) } },
      }),
      "PUT /api/basemaps/bm-osm/thumbnail": { body: { thumbnailUrl: "/t" } },
    });
    await choose("OSM", "Edit");
    const dialog = await screen.findByRole("dialog", { name: "Edit OSM" });
    const name = within(dialog).getByLabelText("Name");
    await userEvent.clear(name);
    await userEvent.type(name, "OpenStreetMap");
    await userEvent.click(within(dialog).getByRole("button", { name: "Save" }));
    expect(await screen.findByText("OpenStreetMap was saved.")).toBeInTheDocument();
    expect(calls.find((call) => call.method === "PATCH")?.body).toEqual({ name: "OpenStreetMap" });
  });

  it("makes a basemap the default", async () => {
    const { calls } = renderPage({
      "POST /api/basemaps/bm-osm/default": { body: { basemap: { ...OSM, isDefault: true } } },
    });
    await choose("OSM", "Make default");
    expect(await screen.findByText("OSM is now the default basemap.")).toBeInTheDocument();
    expect(calls.some((call) => call.path === "/api/basemaps/bm-osm/default")).toBe(true);
  });

  it("deletes a basemap after saying which maps switch", async () => {
    const { calls } = renderPage({ "DELETE /api/basemaps/bm-osm": { status: 204 } });
    await choose("OSM", "Delete");
    const dialog = await screen.findByRole("alertdialog", { name: "Delete “OSM”?" });
    expect(within(dialog).getByText(/2 maps chose this basemap/)).toBeInTheDocument();
    await userEvent.click(within(dialog).getByRole("button", { name: "Delete basemap" }));
    await waitFor(() => expect(calls.some((call) => call.method === "DELETE")).toBe(true));
    expect(await screen.findByText("OSM was deleted.")).toBeInTheDocument();
  });

  it("is for administrators only", () => {
    user.canAdminister = false;
    renderPage();
    expect(screen.getByText("Only administrators manage basemaps.")).toBeInTheDocument();
  });
});

describe("basemap helpers", () => {
  it("shortens URLs and spots query strings", () => {
    expect(shortUrl("https://a.example.org/styles/x.json?key=1")).toBe(
      "a.example.org/styles/x.json?…",
    );
    expect(hasQuery("https://a.example.org/x?key=1")).toBe(true);
    expect(hasQuery("https://a.example.org/x")).toBe(false);
  });
});
