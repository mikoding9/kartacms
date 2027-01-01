import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { KartaMap, MapSummary } from "../api/types.ts";
import { makeLayer, mapsList, renderAt, stubFetch } from "../test/utils.tsx";
import { chooseOption } from "../ui/testing.ts";
import { MapsHomePage, sharingLabel } from "./MapsHomePage.tsx";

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

function summary(overrides: Partial<MapSummary> = {}): MapSummary {
  return {
    id: "m1",
    slug: "city-parks",
    title: "City parks",
    description: null,
    basemapId: null,
    noBasemap: false,
    visibility: "private",
    activeKeyCount: 0,
    listed: true,
    takenDown: false,
    thumbnailUrl: null,
    panelThumbnailUrl: null,
    thumbnailChosen: false,
    canMakePublic: true,
    canEditWithoutClosed: false,
    canEdit: true,
    teams: [],
    keywords: [],
    view: null,
    revision: 1,
    owner: { id: "u1", name: "A" },
    layerCount: 2,
    basemapName: "OpenFreeMap Liberty",
    createdAt: "2026-12-01T10:00:00Z",
    updatedAt: "2026-12-20T10:00:00Z",
    ...overrides,
  };
}

const asMap = (item: MapSummary): KartaMap => {
  const { layerCount: _c, basemapName: _b, ...rest } = item;
  return { ...rest, layers: [], groups: [], design: null };
};

const MAPS = [
  summary(),
  summary({
    id: "m2",
    slug: "rivers",
    title: "Rivers",
    layerCount: 1,
    noBasemap: true,
    basemapName: null,
  }),
];

/** Opens a map's ⋯ menu and chooses an item. */
async function choose(map: string, item: string) {
  await userEvent.click(await screen.findByRole("button", { name: `More actions for ${map}` }));
  await userEvent.click(await screen.findByRole("menuitem", { name: item }));
}

/** The item names in a map's ⋯ menu, or [] when it has none; closes it again. */
async function menuItems(map: string): Promise<string[]> {
  const trigger = screen.queryByRole("button", { name: `More actions for ${map}` });
  if (!trigger) return [];
  await userEvent.click(trigger);
  const names = (await screen.findAllByRole("menuitem")).map((item) => item.textContent ?? "");
  await userEvent.keyboard("{Escape}");
  return names;
}

const card = (name: string) =>
  within(screen.getByRole("list", { name: "Maps" })).getByRole("listitem", { name });

describe("MapsHomePage", () => {
  it("lets an owner withdraw a public map they can't edit, unless admins hold it (D-170)", async () => {
    user.canAdminister = false;
    const locked = { visibility: "public", canEdit: false, canMakePublic: false } as const;
    const { calls } = renderAtHome({
      "GET /api/maps": mapsList([
        summary({ ...locked, title: "Open" }),
        summary({ ...locked, id: "m2", title: "Keyed", activeKeyCount: 1 }),
        summary({
          ...locked,
          id: "m3",
          title: "Granted",
          teams: [{ id: "t1", name: "Field", grants: true }],
        }),
      ]),
      "POST /api/maps/m1/visibility": { body: { map: asMap(summary()) } },
    });
    await screen.findByRole("link", { name: "Open" });
    const viewer = ["Open viewer", "Copy viewer link"];
    expect(await menuItems("Keyed")).toEqual([...viewer, "Duplicate"]);
    expect(await menuItems("Granted")).toEqual([...viewer, "Duplicate"]);
    expect(await menuItems("Open")).toEqual([...viewer, "Duplicate", "Make private", "Delete"]);
    await choose("Open", "Make private");
    await waitFor(() =>
      expect(calls.find((call) => call.path === "/api/maps/m1/visibility")?.body).toEqual({
        visibility: "private",
      }),
    );
  });

  it("lists the maps as cards", async () => {
    renderAtHome({ "GET /api/maps": mapsList(MAPS) });
    expect(await screen.findByRole("link", { name: "City parks" })).toHaveAttribute(
      "href",
      "/maps/m1",
    );
    const parks = within(card("City parks"));
    expect(parks.getByText("2 layers")).toBeInTheDocument();
    expect(parks.getByText("OpenFreeMap Liberty")).toBeInTheDocument();
    expect(parks.getByText(/Updated/)).toBeInTheDocument();
    const rivers = within(card("Rivers"));
    expect(rivers.getByText("1 layer")).toBeInTheDocument();
    expect(rivers.getByText("No basemap")).toBeInTheDocument();
  });

  it("marks public and key-shared maps", async () => {
    renderAtHome({
      "GET /api/maps": mapsList([
        summary({ id: "m1", title: "Open", visibility: "public", activeKeyCount: 2 }),
        summary({ id: "m2", title: "One key", activeKeyCount: 1 }),
        summary({ id: "m3", title: "Shared", activeKeyCount: 3 }),
        summary({ id: "m4", title: "Closed" }),
      ]),
    });
    await screen.findByRole("link", { name: "Open" });
    expect(within(card("Open")).getByText("Public")).toBeInTheDocument();
    expect(within(card("Open")).queryByText(/Shared/)).not.toBeInTheDocument();
    expect(within(card("One key")).getByText("Shared · 1 key")).toBeInTheDocument();
    expect(within(card("Shared")).getByText("Shared · 3 keys")).toBeInTheDocument();
    expect(within(card("Closed")).queryByText(/Public|Shared/)).not.toBeInTheDocument();
  });

  it("prompts to add a layer first when there are none", async () => {
    renderAtHome({
      "GET /api/maps": mapsList([]),
      "GET /api/layers": { body: { layers: [] } },
    });
    expect(await screen.findByRole("link", { name: "Add a layer" })).toHaveAttribute(
      "href",
      "/layers/new",
    );
    expect(screen.queryByRole("button", { name: "New map" })).not.toBeInTheDocument();
  });

  it("creates a map and opens the editor", async () => {
    const { calls, current } = renderAtHome({
      "GET /api/maps": mapsList([]),
      "GET /api/layers": { body: { layers: [makeLayer()] } },
      "POST /api/maps": ({ body }) => ({
        status: 201,
        body: { map: asMap(summary({ id: "new", title: (body as { title: string }).title })) },
      }),
    });
    await userEvent.click(await screen.findByRole("button", { name: "New map" }));
    const dialog = await screen.findByRole("dialog", { name: "New map" });
    await userEvent.type(within(dialog).getByLabelText("Title"), "Harbour");
    await userEvent.click(within(dialog).getByRole("button", { name: "Create map" }));
    await waitFor(() => expect(current()).toBe("/maps/new"));
    expect(calls.find((call) => call.method === "POST")?.body).toEqual({ title: "Harbour" });
  });

  it("duplicates a map with a title", async () => {
    let maps = [...MAPS];
    const { calls } = renderAtHome({
      "GET /api/maps": mapsList(() => maps),
      "POST /api/maps/m1/duplicate": ({ body }) => {
        const copy = summary({ id: "m3", title: (body as { title: string }).title });
        maps = [copy, ...maps];
        return { status: 201, body: { map: asMap(copy) } };
      },
    });
    await choose("City parks", "Duplicate");
    const dialog = await screen.findByRole("dialog", { name: "Duplicate map" });
    expect(within(dialog).getByLabelText("Title")).toHaveValue("City parks (copy)");
    await userEvent.click(within(dialog).getByRole("button", { name: "Duplicate" }));
    expect(await screen.findByRole("link", { name: "City parks (copy)" })).toBeInTheDocument();
    expect(calls.find((call) => call.path.endsWith("/duplicate"))?.body).toEqual({
      title: "City parks (copy)",
    });
  });

  it("renames a map", async () => {
    let maps = [...MAPS];
    const { calls } = renderAtHome({
      "GET /api/maps": mapsList(() => maps),
      "PATCH /api/maps/m2": ({ body }) => {
        const renamed = { ...(maps[1] as MapSummary), ...(body as object) };
        maps = [maps[0] as MapSummary, renamed];
        return { body: { map: asMap(renamed) } };
      },
    });
    await choose("Rivers", "Rename");
    const dialog = await screen.findByRole("dialog", { name: "Rename map" });
    const field = within(dialog).getByLabelText("Title");
    await userEvent.clear(field);
    await userEvent.type(field, "Rivers and lakes");
    await userEvent.click(within(dialog).getByRole("button", { name: "Rename" }));
    expect(await screen.findByRole("link", { name: "Rivers and lakes" })).toBeInTheDocument();
    expect(calls.find((call) => call.method === "PATCH")?.body).toEqual({
      title: "Rivers and lakes",
    });
  });

  it("deletes a map after confirmation", async () => {
    let maps = [...MAPS];
    const { calls } = renderAtHome({
      "GET /api/maps": mapsList(() => maps),
      "DELETE /api/maps/m2": () => {
        maps = maps.filter((map) => map.id !== "m2");
        return { status: 204 };
      },
    });
    await choose("Rivers", "Delete");
    const dialog = await screen.findByRole("alertdialog", { name: "Delete “Rivers”?" });
    await userEvent.click(within(dialog).getByRole("button", { name: "Delete map" }));
    await waitFor(() =>
      expect(screen.queryByRole("link", { name: "Rivers" })).not.toBeInTheDocument(),
    );
    expect(calls.some((call) => call.method === "DELETE" && call.path === "/api/maps/m2")).toBe(
      true,
    );
  });

  it("shows non-admins their maps and public maps, editing only their own (D-085)", async () => {
    user.canAdminister = false;
    renderAtHome({
      "GET /api/maps": mapsList([
        summary({ canEdit: true }),
        summary({
          id: "m9",
          title: "Shared rivers",
          visibility: "public",
          owner: { id: "u9", name: "Ada" },
          canEdit: false,
        }),
      ]),
    });
    await screen.findByRole("listitem", { name: "City parks" });
    expect(await menuItems("City parks")).toEqual(["Duplicate", "Rename", "Delete"]);
    const theirs = screen.getByRole("listitem", { name: "Shared rivers" });
    expect(within(theirs).getByText("By Ada")).toBeInTheDocument();
    // A public map of someone else: its viewer, and a copy of their own.
    expect(await menuItems("Shared rivers")).toEqual([
      "Open viewer",
      "Copy viewer link",
      "Duplicate",
    ]);
    expect(screen.getByRole("button", { name: "New map" })).toBeInTheDocument();
  });

  it("lets a non-admin duplicate a map they see, and says why the server refuses (D-085)", async () => {
    user.canAdminister = false;
    let refuse = true;
    let maps = [
      summary({
        id: "m9",
        title: "Shared rivers",
        visibility: "public",
        owner: { id: "u9", name: "Ada" },
        canEdit: false,
      }),
    ];
    const { calls } = renderAtHome({
      "GET /api/maps": () => ({ body: { maps } }),
      "POST /api/maps/m9/duplicate": ({ body }) => {
        if (refuse) {
          return {
            status: 422,
            body: { error: "layer_not_found", message: "Layer l1 does not exist." },
          };
        }
        const copy = summary({ id: "m3", title: (body as { title: string }).title, canEdit: true });
        maps = [copy, ...maps];
        return { status: 201, body: { map: asMap(copy) } };
      },
    });
    await choose("Shared rivers", "Duplicate");
    const dialog = await screen.findByRole("dialog", { name: "Duplicate map" });
    await userEvent.click(within(dialog).getByRole("button", { name: "Duplicate" }));
    expect(
      await within(dialog).findByText(/shows a layer that none of your teams reads/),
    ).toBeInTheDocument();
    expect(within(dialog).queryByText(/does not exist/)).not.toBeInTheDocument();
    refuse = false;
    await userEvent.click(within(dialog).getByRole("button", { name: "Duplicate" }));
    expect(await screen.findByRole("link", { name: "Shared rivers (copy)" })).toBeInTheDocument();
    expect(calls.filter((call) => call.path.endsWith("/duplicate"))).toHaveLength(2);
  });
});

function renderAtHome(routes: Parameters<typeof stubFetch>[0]) {
  const stub = stubFetch(routes);
  const rendered = renderAt("/maps", <MapsHomePage />);
  return { ...stub, ...rendered };
}

describe("sharingLabel (D-133)", () => {
  const team = (name: string) => ({ id: `r-${name}`, name, grants: false });
  it("names up to two teams, counts more, and adds the keys", () => {
    const base = { visibility: "private" as const, activeKeyCount: 0, listed: true, teams: [] };
    expect(sharingLabel(base, false)).toBeNull();
    expect(sharingLabel({ ...base, teams: [team("Planning")] }, false)).toBe(
      "Shared with Planning",
    );
    expect(sharingLabel({ ...base, teams: [team("Field"), team("Planning")] }, false)).toBe(
      "Shared with Field and Planning",
    );
    expect(
      sharingLabel({ ...base, activeKeyCount: 2, teams: [team("A"), team("B"), team("C")] }, false),
    ).toBe("Shared with 3 teams · 2 keys");
    expect(sharingLabel({ ...base, visibility: "public", listed: false }, false)).toBe(
      "Public · not listed",
    );
    expect(sharingLabel({ ...base, visibility: "public", listed: false }, true)).toBe("Public");
    expect(sharingLabel({ ...base, activeKeyCount: 1 }, false)).toBe("Shared · 1 key");
    expect(sharingLabel({ ...base, visibility: "public", teams: [team("A")] }, false)).toBe(
      "Public",
    );
  });
});

describe("MapsHomePage, finding maps (D-152)", () => {
  afterEach(() => localStorage.clear());

  it("shows each map's picture through the panel's URL, or a placeholder", async () => {
    renderAtHome({
      "GET /api/maps": mapsList([
        summary({ panelThumbnailUrl: "/api/maps/m1/thumbnail?v=t1" }),
        summary({ id: "m2", title: "Rivers", panelThumbnailUrl: null }),
        summary({
          id: "m3",
          title: "Roads",
          panelThumbnailUrl: null,
          layerCount: 6,
          layerTitles: ["A", "B", "C", "D", "E"],
        }),
      ]),
    });
    await screen.findByRole("link", { name: "City parks" });
    expect(card("City parks").querySelector("img")).toHaveAttribute(
      "src",
      "/api/maps/m1/thumbnail?v=t1",
    );
    expect(within(card("Rivers")).getByTestId("map-placeholder")).toBeInTheDocument();
    // Without a picture, its layers tell a map from others (D-198).
    const names = within(card("Roads")).getByRole("list", { name: "Layers on this map" });
    expect(within(names).getAllByRole("listitem")).toHaveLength(5);
    expect(names).toHaveTextContent("ABCDand 2 more");
  });

  it("searches, filters to my maps and sorts by title, in the URL", async () => {
    const { current } = renderAtHome({
      "GET /api/maps": mapsList([
        summary({ id: "a", title: "Zoning", keywords: ["planning"] }),
        summary({ id: "b", title: "Bus stops", owner: { id: "u9", name: "Ada" } }),
        summary({ id: "c", title: "Allotments" }),
      ]),
    });
    await screen.findByRole("link", { name: "Zoning" });
    const titles = () =>
      within(screen.getByRole("list", { name: "Maps" }))
        .getAllByRole("listitem")
        .map((item) => item.getAttribute("aria-label"));

    await userEvent.type(screen.getByRole("searchbox", { name: "Search maps" }), "plann");
    await waitFor(() => expect(titles()).toEqual(["Zoning"]));
    await userEvent.clear(screen.getByRole("searchbox", { name: "Search maps" }));
    await waitFor(() => expect(titles()).toHaveLength(3));

    await chooseOption(screen.getByRole("combobox", { name: "Show" }), "My maps");
    await waitFor(() => expect(titles()).toEqual(["Zoning", "Allotments"]));
    await chooseOption(screen.getByRole("combobox", { name: "Sort by" }), "Title (A to Z)");
    await waitFor(() => expect(titles()).toEqual(["Allotments", "Zoning"]));
    expect(current()).toContain("show=mine");
    expect(current()).toContain("sort=title");
  });

  it("asks for one page, and lets the server search, filter and sort (D-226)", async () => {
    const many = Array.from({ length: 60 }, (_, index) =>
      summary({
        id: `m${index}`,
        title: `Map ${String(index).padStart(2, "0")}`,
        updatedAt: new Date(Date.UTC(2026, 11, 20, 0, 60 - index)).toISOString(),
      }),
    );
    const { calls, current } = renderAtHome({ "GET /api/maps": mapsList(many) });
    await screen.findByRole("link", { name: "Map 00" });
    const asked = () => calls.filter((call) => call.path === "/api/maps").map((call) => call.url);
    expect(asked()).toEqual(["/api/maps?sort=-updated&limit=50"]);
    expect(screen.getByRole("list", { name: "Maps" }).children).toHaveLength(50);
    expect(screen.getByText("60 maps")).toBeInTheDocument();
    const pages = screen.getByRole("navigation", { name: "Pages" });
    expect(within(pages).getByText("1–50 of 60")).toBeInTheDocument();

    await userEvent.click(within(pages).getByRole("button", { name: "Next page" }));
    await screen.findByRole("link", { name: "Map 59" });
    expect(asked().at(-1)).toBe("/api/maps?sort=-updated&limit=50&offset=50");
    expect(screen.getByRole("list", { name: "Maps" }).children).toHaveLength(10);
    expect(current()).toContain("page=2");

    // A search starts at the first page again.
    await userEvent.type(screen.getByRole("searchbox", { name: "Search maps" }), "Map 07");
    await waitFor(() => expect(screen.getByText("1 map")).toBeInTheDocument());
    expect(asked().at(-1)).toBe("/api/maps?q=Map+07&sort=-updated&limit=50");
    await userEvent.clear(screen.getByRole("searchbox", { name: "Search maps" }));
    await waitFor(() => expect(screen.getByText("60 maps")).toBeInTheDocument());

    await chooseOption(screen.getByRole("combobox", { name: "Show" }), "Public, not listed");
    await waitFor(() =>
      expect(asked().at(-1)).toBe(
        "/api/maps?visibility=public&listed=false&sort=-updated&limit=50",
      ),
    );
    expect(await screen.findByText("No maps match")).toBeInTheDocument();
  });

  it("sorts the list by a column on the server, and passes over a sort it doesn't know", async () => {
    localStorage.setItem("karta.maps.layout", "list");
    const stub = stubFetch({
      "GET /api/maps": mapsList([
        summary({ id: "a", title: "Zoning", layerCount: 1 }),
        summary({ id: "b", title: "Bus stops", layerCount: 7 }),
      ]),
    });
    renderAt("/maps?sort=-updatedAt", <MapsHomePage />);
    const table = await screen.findByRole("table", { name: "Maps" });
    expect(stub.calls[0]?.url).toBe("/api/maps?sort=-updated&limit=50");
    await userEvent.click(within(table).getByRole("button", { name: /Layers/ }));
    await waitFor(() => expect(stub.calls.at(-1)?.url).toBe("/api/maps?sort=layers&limit=50"));
    const titles = () =>
      within(table)
        .getAllByRole("link")
        .map((link) => link.textContent);
    await waitFor(() => expect(titles()).toEqual(["Zoning", "Bus stops"]));
  });

  it("switches to a list with bulk delete, and keeps the choice", async () => {
    const { unmount } = renderAtHome({ "GET /api/maps": mapsList(MAPS) });
    await screen.findByRole("link", { name: "City parks" });
    await userEvent.click(screen.getByRole("button", { name: "List view" }));
    const table = await screen.findByRole("table", { name: "Maps" });
    expect(within(table).getByRole("link", { name: "Rivers" })).toBeInTheDocument();
    await userEvent.click(within(table).getByRole("checkbox", { name: "Select Rivers" }));
    expect(screen.getByRole("button", { name: "Delete" })).toBeInTheDocument();
    unmount();

    renderAtHome({ "GET /api/maps": mapsList(MAPS) });
    expect(await screen.findByRole("table", { name: "Maps" })).toBeInTheDocument();
  });
});
