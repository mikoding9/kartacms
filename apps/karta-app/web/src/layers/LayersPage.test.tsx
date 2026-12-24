import { screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { makeLayer, renderAt, stubFetch } from "../test/utils.tsx";
import { LayersPage } from "./LayersPage.tsx";

const user = vi.hoisted(() => ({ canAdminister: true, teams: [{ id: "t-field", name: "Field" }] }));
vi.mock("../auth/RequireSession.tsx", () => ({
  useCurrentUser: () => ({
    id: "u1",
    email: "a@example.org",
    name: "A",
    role: user.canAdminister ? "admin" : "viewer",
    abilities: user.canAdminister ? ["administer", "manage_layers", "edit_features"] : [],
    teams: user.canAdminister ? [] : user.teams,
  }),
}));

beforeEach(() => {
  user.canAdminister = true;
  user.teams = [{ id: "t-field", name: "Field" }];
});
afterEach(() => {
  vi.unstubAllGlobals();
});

describe("LayersPage", () => {
  it("asks the server for one sorted page, with the filters from the URL (D-143)", async () => {
    const { calls } = stubFetch({
      "GET /api/layers": { body: { layers: [makeLayer()], total: 140 } },
    });
    renderAt("/layers?kind=raster&page=2", <LayersPage />);
    expect(await screen.findByText("51–51 of 140")).toBeInTheDocument();
    expect(calls.at(-1)?.url).toBe("/api/layers?limit=50&offset=50&sort=title&kind=raster");
    expect(screen.getByRole("columnheader", { name: /Title/ })).toHaveAttribute(
      "aria-sort",
      "ascending",
    );
  });

  it("shows a spinner while loading", () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(() => new Promise(() => {})),
    );
    renderAt("/layers", <LayersPage />);
    expect(screen.getByRole("status", { name: "Loading layers" })).toBeInTheDocument();
  });

  it("shows the empty state with an add action for admins", async () => {
    stubFetch({ "GET /api/layers": { body: { layers: [] } } });
    const { location } = renderAt("/layers", <LayersPage />);
    expect(await screen.findByText("No layers yet")).toBeInTheDocument();
    const buttons = screen.getAllByRole("button", { name: "Add layer" });
    expect(buttons).toHaveLength(2);
    await userEvent.click(buttons[1] as HTMLElement);
    await vi.waitFor(() => expect(location.history.at(-1)).toBe("/layers/new"));
  });

  it("shows an error", async () => {
    stubFetch({
      "GET /api/layers": { status: 500, body: { error: "internal", message: "Database down." } },
    });
    renderAt("/layers", <LayersPage />);
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("Database down.");
  });

  it("lists layers with source, geometry, badges and a link", async () => {
    stubFetch({
      "GET /api/layers": {
        body: {
          layers: [
            makeLayer({ mode: "cached", cacheMaxAgeSeconds: 3600 }),
            makeLayer({
              id: "3",
              title: "Parks",
              sourceTable: "parks",
              mode: "published",
              currentBuildId: "b1",
            }),
            makeLayer({
              id: "2",
              title: "Rivers",
              sourceTable: "rivers",
              visibility: "public",
              geometryType: "LineString",
              srid: 3857,
            }),
          ],
        },
      },
    });
    renderAt("/layers", <LayersPage />);
    const link = await screen.findByRole("link", { name: "Country borders" });
    expect(link).toHaveAttribute("href", "/layers/11111111-1111-4111-8111-111111111111");
    const rows = screen.getAllByRole("row");
    expect(rows).toHaveLength(4);
    expect(within(rows[2] as HTMLElement).getByText("Published")).toBeInTheDocument();
    const rivers = within(rows[3] as HTMLElement);
    expect(rivers.getByText("public.rivers")).toBeInTheDocument();
    expect(rivers.getByText("LineString · EPSG:3857")).toBeInTheDocument();
    expect(rivers.getByText("Public")).toBeInTheDocument();
    expect(rivers.queryByText("Live")).not.toBeInTheDocument();
    expect(within(rows[1] as HTMLElement).getByText("Private")).toBeInTheDocument();
    expect(within(rows[1] as HTMLElement).getByText("Cached")).toBeInTheDocument();
  });

  it("marks each layer with an icon of what it is made of (D-198)", async () => {
    const kinds = [
      { title: "A", geometryType: "MultiPoint" },
      { title: "B", geometryType: "LineString" },
      { title: "C", geometryType: "MultiPolygon" },
      { title: "D", geometryType: "Geometry" },
      { title: "E", kind: "raster" as const, geometryType: null },
    ];
    stubFetch({
      "GET /api/layers": {
        body: { layers: kinds.map((kind, index) => makeLayer({ id: `${index}`, ...kind })) },
      },
    });
    renderAt("/layers", <LayersPage />);
    await screen.findByRole("link", { name: "A" });
    const icons = kinds.map(
      ({ title }) =>
        screen.getByRole("link", { name: title }).parentElement?.querySelector("svg")?.innerHTML,
    );
    expect(icons.every(Boolean)).toBe(true);
    expect(new Set(icons).size).toBe(5);
  });

  it("says so to someone in no team (D-165)", async () => {
    user.canAdminister = false;
    user.teams = [];
    stubFetch({ "GET /api/layers": { body: { layers: [] } } });
    renderAt("/layers", <LayersPage />);
    expect(
      await screen.findByText("You're not in a team yet, so you see public layers only."),
    ).toBeInTheDocument();
  });

  it("hides the add action from non-admins", async () => {
    user.canAdminister = false;
    stubFetch({ "GET /api/layers": { body: { layers: [] } } });
    renderAt("/layers", <LayersPage />);
    expect(await screen.findByText("No layers yet")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Add layer" })).not.toBeInTheDocument();
  });
});
