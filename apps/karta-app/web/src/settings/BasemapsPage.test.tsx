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

beforeEach(() => {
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
};
const OSM: Basemap = {
  id: "bm-osm",
  name: "OSM",
  type: "raster_tiles",
  url: "https://tile.openstreetmap.org/{z}/{x}/{y}.png",
  attribution: "© OpenStreetMap contributors",
  isDefault: false,
  usedBy: 2,
};

function renderPage(routes: StubRoutes = {}) {
  const stub = stubFetch({
    "GET /api/basemaps": { body: { basemaps: [LIBERTY, OSM] } },
    ...routes,
  });
  return { ...stub, ...renderAt("/assets/basemaps", <BasemapsPage />) };
}

const row = (name: string) => screen.getByRole("row", { name });

describe("BasemapsPage", () => {
  it("lists the basemaps with the default and their use", async () => {
    renderPage();
    await screen.findByRole("row", { name: "Liberty" });
    const liberty = within(row("Liberty"));
    expect(liberty.getByText("Default")).toBeInTheDocument();
    expect(liberty.getByText("Vector style")).toBeInTheDocument();
    expect(liberty.getByText("No maps")).toBeInTheDocument();
    // Disabled but focusable, so its reason shows in a tooltip.
    expect(liberty.getByRole("button", { name: "Delete Liberty" })).toHaveAttribute(
      "aria-disabled",
      "true",
    );
    expect(liberty.getByRole("button", { name: "Delete Liberty" })).toHaveAccessibleDescription(
      /default basemap cannot be deleted/,
    );
    expect(
      liberty.queryByRole("button", { name: "Make Liberty the default" }),
    ).not.toBeInTheDocument();
    const osm = within(row("OSM"));
    expect(osm.getByText("2 maps")).toBeInTheDocument();
    expect(osm.getByText("tile.openstreetmap.org/{z}/{x}/{y}.png")).toBeInTheDocument();
  });

  it("adds a basemap after a check that fills the name", async () => {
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
    await userEvent.click(within(dialog).getByRole("button", { name: "Check" }));
    expect(await within(dialog).findByText("Reachable: “Positron”.")).toBeInTheDocument();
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
    await userEvent.click(within(dialog).getByRole("button", { name: "Check" }));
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
    });
    await userEvent.click(await screen.findByRole("button", { name: "Edit OSM" }));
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
    await userEvent.click(await screen.findByRole("button", { name: "Make OSM the default" }));
    expect(await screen.findByText("OSM is now the default basemap.")).toBeInTheDocument();
    expect(calls.some((call) => call.path === "/api/basemaps/bm-osm/default")).toBe(true);
  });

  it("deletes a basemap after saying which maps switch", async () => {
    const { calls } = renderPage({ "DELETE /api/basemaps/bm-osm": { status: 204 } });
    await userEvent.click(await screen.findByRole("button", { name: "Delete OSM" }));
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
