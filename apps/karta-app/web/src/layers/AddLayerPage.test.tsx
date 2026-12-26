import { screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SourceTable } from "../api/types.ts";
import { makeLayer, renderAt, stubFetch } from "../test/utils.tsx";
import { chooseOption } from "../ui/testing.ts";
import { AddLayerPage, analyseSource } from "./AddLayerPage.tsx";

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

function source(overrides: Partial<SourceTable> = {}): SourceTable {
  return {
    schema: "public",
    table: "country_borders",
    kind: "table",
    geometryColumns: [{ name: "geom", type: "MultiPolygon", srid: 4326 }],
    primaryKey: ["id"],
    attributes: [
      { name: "id", type: "integer" },
      { name: "name", type: "text" },
    ],
    estimatedRows: 250,
    ...overrides,
  };
}

const NEW_ID = "22222222-2222-4222-8222-222222222222";

function rowFor(name: string): HTMLElement {
  const item = screen.getByText(name).closest("li");
  if (!item) throw new Error(`no row for ${name}`);
  return item;
}

describe("analyseSource", () => {
  it("flags missing SRID, missing and composite keys", () => {
    expect(
      analyseSource(source({ geometryColumns: [{ name: "g", type: "Point", srid: 0 }] })).blockers,
    ).toHaveLength(1);
    expect(analyseSource(source({ primaryKey: [] })).blockers[0]).toMatch(/no primary key/);
    expect(analyseSource(source({ primaryKey: ["a", "b"] })).blockers[0]).toMatch(/composite/);
    expect(analyseSource(source({ kind: "view", primaryKey: [] }))).toMatchObject({
      blockers: [],
      needsKeyChoice: true,
    });
  });
});

describe("AddLayerPage", () => {
  it("explains grants when Karta can read no tables", async () => {
    stubFetch({
      "GET /api/sources/postgis": { body: { tables: [] } },
      "GET /api/layers": { body: { layers: [] } },
    });
    renderAt("/layers/new", <AddLayerPage />);
    expect(await screen.findByText("No tables Karta can read")).toBeInTheDocument();
    expect(
      screen.getByText(/Karta only sees tables its database role can read/),
    ).toBeInTheDocument();
    expect(screen.getByText(/GRANT USAGE ON SCHEMA myschema TO karta_app;/)).toHaveTextContent(
      "GRANT SELECT ON myschema.mytable TO karta_app;",
    );
    expect(screen.getByText(/needs a geometry column/)).toBeInTheDocument();
  });

  it("offers uploads and remote sources to admins", async () => {
    stubFetch({
      "GET /api/sources/postgis": { body: { tables: [] } },
      "GET /api/layers": { body: { layers: [] } },
    });
    renderAt("/layers/new", <AddLayerPage />);
    expect(screen.getByRole("button", { name: /PostGIS table/ })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    expect(screen.getByRole("button", { name: /Upload a file/ })).toBeEnabled();
    expect(screen.getByRole("button", { name: /Remote source/ })).toBeEnabled();
  });

  it("lists tables, marks registered ones, filters and shows problems", async () => {
    stubFetch({
      "GET /api/sources/postgis": {
        body: {
          tables: [
            source(),
            source({ table: "rivers", estimatedRows: -1 }),
            source({ table: "no_srid", geometryColumns: [{ name: "g", type: "Point", srid: 0 }] }),
            source({ table: "no_key", primaryKey: [] }),
          ],
        },
      },
      "GET /api/layers": { body: { layers: [makeLayer()] } },
    });
    renderAt("/layers/new", <AddLayerPage />);
    await screen.findByText("public.country_borders");

    const registered = within(rowFor("public.country_borders"));
    expect(registered.getByText("Registered")).toBeInTheDocument();
    expect(registered.queryByRole("button", { name: /Register/ })).not.toBeInTheDocument();
    expect(registered.getByText("≈ 250")).toBeInTheDocument();

    const rivers = within(rowFor("public.rivers"));
    expect(rivers.getByText("unknown")).toBeInTheDocument();
    expect(rivers.getByRole("button", { name: "Register public.rivers" })).toBeEnabled();

    expect(within(rowFor("public.no_srid")).getByText(/has no SRID/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Register public.no_srid" })).toBeDisabled();
    expect(within(rowFor("public.no_key")).getByText(/no primary key/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Register public.no_key" })).toBeDisabled();

    await userEvent.type(screen.getByRole("searchbox", { name: "Filter tables" }), "riv");
    expect(screen.queryByText("public.no_key")).not.toBeInTheDocument();
    expect(screen.getByText("public.rivers")).toBeInTheDocument();
  });

  it("registers a table and opens the new layer", async () => {
    const { calls } = stubFetch({
      "GET /api/sources/postgis": { body: { tables: [source({ table: "country_borders" })] } },
      "GET /api/layers": { body: { layers: [] } },
      "POST /api/layers": { status: 201, body: { layer: makeLayer({ id: NEW_ID }) } },
    });
    const { location } = renderAt("/layers/new", <AddLayerPage />);
    await userEvent.click(
      await screen.findByRole("button", { name: "Register public.country_borders" }),
    );
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByLabelText("Title")).toHaveValue("Country borders");
    expect(within(dialog).queryByLabelText("Key column")).not.toBeInTheDocument();
    await userEvent.click(within(dialog).getByRole("button", { name: "Register" }));

    await vi.waitFor(() => expect(location.history.at(-1)).toBe(`/layers/${NEW_ID}`));
    expect(calls.find((c) => c.method === "POST")?.body).toEqual({
      schema: "public",
      table: "country_borders",
      title: "Country borders",
      geometryColumn: "geom",
    });
  });

  it("requires a key column for a view", async () => {
    const { calls } = stubFetch({
      "GET /api/sources/postgis": {
        body: { tables: [source({ table: "city_view", kind: "view", primaryKey: [] })] },
      },
      "GET /api/layers": { body: { layers: [] } },
      "POST /api/layers": { status: 201, body: { layer: makeLayer({ id: NEW_ID }) } },
    });
    renderAt("/layers/new", <AddLayerPage />);
    expect(await screen.findByText(/choose a column with unique values/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Register public.city_view" }));
    const dialog = await screen.findByRole("dialog");
    await userEvent.click(within(dialog).getByRole("button", { name: "Register" }));
    expect(within(dialog).getByText("Choose a column with unique values.")).toBeInTheDocument();
    expect(calls.some((c) => c.method === "POST")).toBe(false);

    await chooseOption(within(dialog).getByLabelText("Key column"), "id (integer)");
    await userEvent.click(within(dialog).getByRole("button", { name: "Register" }));
    await vi.waitFor(() =>
      expect(calls.find((c) => c.method === "POST")?.body).toMatchObject({ primaryKey: "id" }),
    );
  });

  it("says beside the key column that its values repeat, and that a key wasn't checked", async () => {
    let answer: { status: number; body: unknown } = {
      status: 422,
      body: { error: "key_not_unique", message: "The column id does not tell the rows apart." },
    };
    stubFetch({
      "GET /api/sources/postgis": {
        body: { tables: [source({ table: "city_view", kind: "view", primaryKey: [] })] },
      },
      "GET /api/layers": { body: { layers: [] } },
      "POST /api/layers": () => answer,
    });
    const { location } = renderAt("/layers/new", <AddLayerPage />);
    await userEvent.click(await screen.findByRole("button", { name: "Register public.city_view" }));
    const dialog = await screen.findByRole("dialog");
    await chooseOption(within(dialog).getByLabelText("Key column"), "id (integer)");
    await userEvent.click(within(dialog).getByRole("button", { name: "Register" }));
    expect(
      await within(dialog).findByText("The column id does not tell the rows apart."),
    ).toBeInTheDocument();
    expect(location.history.at(-1)).toBe("/layers/new");

    answer = {
      status: 201,
      body: { layer: makeLayer({ id: NEW_ID, primaryKey: "id" }), keyCheck: "not_checked" },
    };
    await userEvent.click(within(dialog).getByRole("button", { name: "Register" }));
    await vi.waitFor(() => expect(location.history.at(-1)).toBe(`/layers/${NEW_ID}`));
    expect(
      await screen.findByText(/it wasn't checked that “id” has a different value/),
    ).toBeInTheDocument();
  });

  it("asks which geometry column to use when there are several", async () => {
    const { calls } = stubFetch({
      "GET /api/sources/postgis": {
        body: {
          tables: [
            source({
              table: "parcels",
              geometryColumns: [
                { name: "outline", type: "Polygon", srid: 4326 },
                { name: "centroid", type: "Point", srid: 4326 },
              ],
            }),
          ],
        },
      },
      "GET /api/layers": { body: { layers: [] } },
      "POST /api/layers": { status: 201, body: { layer: makeLayer({ id: NEW_ID }) } },
    });
    renderAt("/layers/new", <AddLayerPage />);
    expect(await screen.findByText(/several geometry columns/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Register public.parcels" }));
    const dialog = await screen.findByRole("dialog");
    await userEvent.click(within(dialog).getByRole("button", { name: "Register" }));
    expect(within(dialog).getByText("Choose a geometry column.")).toBeInTheDocument();
    await chooseOption(
      within(dialog).getByLabelText("Geometry column"),
      "centroid (Point, EPSG:4326)",
    );
    await userEvent.click(within(dialog).getByRole("button", { name: "Register" }));
    await vi.waitFor(() =>
      expect(calls.find((c) => c.method === "POST")?.body).toMatchObject({
        geometryColumn: "centroid",
      }),
    );
  });

  it.each([
    [409, "already_registered", "This table is already registered as a layer."],
    [422, "srid_unknown", "The geometry column has no SRID."],
  ])("shows the server's %i %s message", async (status, code, message) => {
    stubFetch({
      "GET /api/sources/postgis": { body: { tables: [source()] } },
      "GET /api/layers": { body: { layers: [] } },
      "POST /api/layers": { status, body: { error: code, message } },
    });
    renderAt("/layers/new", <AddLayerPage />);
    await userEvent.click(
      await screen.findByRole("button", { name: "Register public.country_borders" }),
    );
    const dialog = await screen.findByRole("dialog");
    await userEvent.click(within(dialog).getByRole("button", { name: "Register" }));
    expect(await within(dialog).findByRole("alert")).toHaveTextContent(message);
  });

  it("shows the key field when the server asks for one", async () => {
    stubFetch({
      "GET /api/sources/postgis": {
        body: { tables: [source({ kind: "foreign_table", primaryKey: ["id"] })] },
      },
      "GET /api/layers": { body: { layers: [] } },
      "POST /api/layers": {
        status: 400,
        body: { error: "primary_key_required", message: "Name a column with unique values." },
      },
    });
    renderAt("/layers/new", <AddLayerPage />);
    await userEvent.click(
      await screen.findByRole("button", { name: "Register public.country_borders" }),
    );
    const dialog = await screen.findByRole("dialog");
    await userEvent.click(within(dialog).getByRole("button", { name: "Register" }));
    expect(await within(dialog).findByLabelText("Key column")).toBeInTheDocument();
    expect(within(dialog).getByText("Name a column with unique values.")).toBeInTheDocument();
  });
});
