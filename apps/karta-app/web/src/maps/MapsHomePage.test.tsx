import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { KartaMap, MapSummary } from "../api/types.ts";
import { makeLayer, renderAt, stubFetch } from "../test/utils.tsx";
import { MapsHomePage, sharingLabel } from "./MapsHomePage.tsx";

const user = vi.hoisted(() => ({ isAdmin: true }));
vi.mock("../auth/RequireSession.tsx", () => ({
  useCurrentUser: () => ({
    id: "u1",
    email: "a@example.org",
    name: "A",
    roleId: "r1",
    roleName: "admin",
    isAdmin: user.isAdmin,
  }),
}));

beforeEach(() => {
  user.isAdmin = true;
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
  return { ...rest, layers: [] };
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

const card = (name: string) =>
  within(screen.getByRole("list", { name: "Maps" })).getByRole("listitem", { name });

describe("MapsHomePage", () => {
  it("lists the maps as cards", async () => {
    renderAtHome({ "GET /api/maps": { body: { maps: MAPS } } });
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
      "GET /api/maps": {
        body: {
          maps: [
            summary({ id: "m1", title: "Open", visibility: "public", activeKeyCount: 2 }),
            summary({ id: "m2", title: "One key", activeKeyCount: 1 }),
            summary({ id: "m3", title: "Shared", activeKeyCount: 3 }),
            summary({ id: "m4", title: "Closed" }),
          ],
        },
      },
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
      "GET /api/maps": { body: { maps: [] } },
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
      "GET /api/maps": { body: { maps: [] } },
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
      "GET /api/maps": () => ({ body: { maps } }),
      "POST /api/maps/m1/duplicate": ({ body }) => {
        const copy = summary({ id: "m3", title: (body as { title: string }).title });
        maps = [copy, ...maps];
        return { status: 201, body: { map: asMap(copy) } };
      },
    });
    await userEvent.click(await screen.findByRole("button", { name: "Duplicate City parks" }));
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
      "GET /api/maps": () => ({ body: { maps } }),
      "PATCH /api/maps/m2": ({ body }) => {
        const renamed = { ...(maps[1] as MapSummary), ...(body as object) };
        maps = [maps[0] as MapSummary, renamed];
        return { body: { map: asMap(renamed) } };
      },
    });
    await userEvent.click(await screen.findByRole("button", { name: "Rename Rivers" }));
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
    const { calls } = renderAtHome({
      "GET /api/maps": { body: { maps: MAPS } },
      "DELETE /api/maps/m2": { status: 204 },
    });
    await userEvent.click(await screen.findByRole("button", { name: "Delete Rivers" }));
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
    user.isAdmin = false;
    renderAtHome({
      "GET /api/maps": {
        body: {
          maps: [
            summary({ canEdit: true }),
            summary({
              id: "m9",
              title: "Shared rivers",
              visibility: "public",
              owner: { id: "u9", name: "Ada" },
              canEdit: false,
            }),
          ],
        },
      },
    });
    const mine = await screen.findByRole("listitem", { name: "City parks" });
    expect(within(mine).getByRole("button", { name: "Rename City parks" })).toBeInTheDocument();
    expect(within(mine).getByRole("button", { name: "Delete City parks" })).toBeInTheDocument();
    expect(
      within(mine).queryByRole("button", { name: "Duplicate City parks" }),
    ).not.toBeInTheDocument();
    const theirs = screen.getByRole("listitem", { name: "Shared rivers" });
    expect(within(theirs).getByText("By Ada")).toBeInTheDocument();
    expect(within(theirs).queryByRole("button")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "New map" })).toBeInTheDocument();
  });
});

function renderAtHome(routes: Parameters<typeof stubFetch>[0]) {
  const stub = stubFetch(routes);
  const rendered = renderAt("/maps", <MapsHomePage />);
  return { ...stub, ...rendered };
}

describe("sharingLabel (D-133)", () => {
  const role = (name: string) => ({ id: `r-${name}`, name, grants: false });
  it("names up to two roles, counts more, and adds the keys", () => {
    const base = { visibility: "private" as const, activeKeyCount: 0 };
    expect(sharingLabel({ ...base, roles: [] })).toBeNull();
    expect(sharingLabel({ ...base, roles: [role("Planning")] })).toBe("Shared with Planning");
    expect(sharingLabel({ ...base, roles: [role("Field"), role("Planning")] })).toBe(
      "Shared with Field and Planning",
    );
    expect(
      sharingLabel({ ...base, activeKeyCount: 2, roles: [role("A"), role("B"), role("C")] }),
    ).toBe("Shared with 3 roles · 2 keys");
    expect(sharingLabel({ ...base, activeKeyCount: 1 })).toBe("Shared · 1 key");
    expect(sharingLabel({ visibility: "public", activeKeyCount: 0, roles: [role("A")] })).toBe(
      "Public",
    );
  });
});
