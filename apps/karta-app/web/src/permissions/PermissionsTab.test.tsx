import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useEffect } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { LayerPermissions, PermissionJson, TeamJson } from "../api/types.ts";
import { LayerDetailPage } from "../layers/LayerDetailPage.tsx";
import type { TileTokenSource } from "../map/tileToken.ts";
import { makeLayer, renderAt, type StubRoutes, stubFetch, tokenRoute } from "../test/utils.tsx";
import { chooseOption } from "../ui/testing.ts";
import { readerTimeZone } from "./ruleDraft.ts";

vi.mock("../auth/RequireSession.tsx", () => ({
  useCurrentUser: () => ({
    id: "u1",
    email: "a@example.org",
    name: "A",
    role: "admin",
    abilities: ["administer", "manage_layers", "edit_features"],
    teams: [],
  }),
}));
vi.mock("../map/LayerMap.tsx", () => ({
  LayerMap: ({
    slug,
    tokenSource,
    notVisibleTitle,
  }: {
    slug: string;
    tokenSource?: TileTokenSource;
    notVisibleTitle?: string;
  }) => {
    useEffect(() => {
      void tokenSource?.get();
    }, [tokenSource]);
    return (
      <div data-testid="layer-map">
        map {slug} {tokenSource ? `as team (${notVisibleTitle})` : ""}
      </div>
    );
  },
}));
vi.mock("./AreaMap.tsx", () => ({
  AreaMap: () => <div data-testid="area-map" />,
}));

afterEach(() => vi.unstubAllGlobals());

const layer = makeLayer({
  attributes: [
    { name: "region", type: "text" },
    { name: "population", type: "integer" },
  ],
});
const PATH = `/api/layers/${layer.id}`;

const team = (id: string, name: string, memberCount: number, layerCount: number): TeamJson => ({
  id,
  name,
  description: null,
  canMakePublic: false,
  memberCount,
  layerCount,
  mapCount: 0,
  personal: false,
  personalUserId: null,
  createdAt: "",
});
const TEAMS: TeamJson[] = [
  team("r-viewer", "Viewer", 2, 1),
  team("r-staff", "Staff", 1, 1),
  team("r-guest", "Guests", 0, 0),
];

function permission(overrides: Partial<PermissionJson>): PermissionJson {
  return {
    id: "p1",
    teamId: "r-viewer",
    teamName: "Viewer",
    layerId: layer.id,
    layerSlug: layer.slug,
    layerTitle: layer.title,
    export: false,
    write: false,
    manage: false,
    rowFilter: null,
    rowFilterText: null,
    ruleFits: true,
    createdAt: "",
    updatedAt: "",
    ...overrides,
  };
}

const PERMISSIONS: LayerPermissions = {
  permissions: [
    permission({
      rowFilter: { attr: "region", op: "eq", value: "West" },
      rowFilterText: "region is “West”",
    }),
    permission({ id: "p2", teamId: "r-staff", teamName: "Staff" }),
  ],
  rowRules: { allowed: true, reason: null },
};

function renderTab(routes: StubRoutes = {}) {
  const stub = stubFetch({
    [`GET ${PATH}`]: { body: { layer } },
    "GET /api/teams": { body: { teams: TEAMS } },
    [`GET ${PATH}/permissions`]: { body: PERMISSIONS },
    [`GET ${PATH}/maps`]: { body: { maps: [], otherMaps: 0, otherOpening: 0 } },
    ...routes,
  });
  const rendered = renderAt(
    `/layers/${layer.id}/permissions`,
    <LayerDetailPage id={layer.id} tab="permissions" />,
  );
  return { ...stub, ...rendered };
}

const teams = async () => within(await screen.findByRole("region", { name: "Teams" }));

describe("Can manage (D-169)", () => {
  it("is saved beside the others, and is off and explained with a row rule or without read", async () => {
    const { calls } = renderTab({
      [`PUT ${PATH}/permissions/r-staff`]: { body: { permission: permission({ id: "p2" }) } },
    });
    const table = await teams();
    const ruled = table.getByRole("checkbox", { name: "Viewer may manage" });
    expect(ruled).toHaveAttribute("aria-disabled", "true");
    await userEvent.hover(ruled.parentElement as HTMLElement);
    expect(
      await screen.findByText("Needs whole-layer read, so not with a row rule."),
    ).toBeInTheDocument();
    expect(table.getByRole("checkbox", { name: "Guests may manage" })).toHaveAttribute(
      "aria-disabled",
      "true",
    );
    await userEvent.click(table.getByRole("checkbox", { name: "Staff may manage" }));
    await waitFor(() =>
      expect(calls.find((call) => call.method === "PUT")?.body).toEqual({
        rowFilter: null,
        export: false,
        write: false,
        manage: true,
      }),
    );
  });

  it("says a row rule takes it away, and sends it so", async () => {
    const { calls } = renderTab({
      [`GET ${PATH}/permissions`]: {
        body: {
          ...PERMISSIONS,
          permissions: [
            permission({ id: "p2", teamId: "r-staff", teamName: "Staff", manage: true }),
          ],
        },
      },
      [`PUT ${PATH}/permissions/r-staff`]: { body: { permission: permission({ id: "p2" }) } },
    });
    await userEvent.click(await screen.findByRole("button", { name: "Edit access of Staff" }));
    expect(screen.queryByText(/takes away “Can manage”/)).toBeNull();
    // Whole layer keeps it.
    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() =>
      expect(calls.find((call) => call.method === "PUT")?.body).toMatchObject({ manage: true }),
    );
    await userEvent.click(await screen.findByRole("button", { name: "Edit access of Staff" }));
    await userEvent.click(screen.getByRole("radio", { name: /Rows matching a rule/ }));
    expect(screen.getByText(/takes away “Can manage”/)).toBeInTheDocument();
  });
});

describe("a row rule on a layer that public maps show (D-225)", () => {
  const WEST = { attr: "region", op: "eq", value: "West" } as const;
  const CITY = { id: "m1", slug: "city", title: "City" };
  const COAST = { id: "m2", slug: "coast", title: "Coast" };
  const onMaps = (maps: object[], otherOpening = 0) => ({
    body: {
      maps: maps.map((map) => ({ ...map, blocksDelete: false, opensLayer: true })),
      otherMaps: otherOpening,
      otherOpening,
    },
  });
  const save = async () => {
    await userEvent.click(await screen.findByRole("button", { name: "Edit access of Viewer" }));
    await userEvent.click(screen.getByRole("button", { name: "Save" }));
  };
  const puts = (calls: { method: string; body?: unknown }[]) =>
    calls.filter((call) => call.method === "PUT").map((call) => call.body);

  it("asks before it stores the rule, and names the maps", async () => {
    const { calls } = renderTab({
      [`GET ${PATH}/maps`]: {
        body: {
          maps: [
            { ...CITY, blocksDelete: false, opensLayer: true },
            { ...COAST, blocksDelete: false, opensLayer: true },
            { id: "m3", slug: "own", title: "Own", blocksDelete: false, opensLayer: false },
          ],
          otherMaps: 0,
          otherOpening: 0,
        },
      },
    });
    await save();
    const dialog = await screen.findByRole("alertdialog", {
      name: "Everyone still sees every row on public maps",
    });
    expect(dialog).toHaveTextContent(
      "The rule hides rows from Viewer only. These public maps show every row of this layer to everyone: City, Coast.",
    );
    expect(dialog).toHaveTextContent(
      "If you leave them public, everyone still sees all rows there, people in Viewer too.",
    );
    expect(within(dialog).queryByText("Own")).toBeNull();
    expect(within(dialog).getByRole("link", { name: "City" })).toHaveAttribute("href", "/maps/m1");
    expect(puts(calls)).toEqual([]);

    await userEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(puts(calls)).toEqual([]);
    // The editor is still open, with the rule as it was.
    expect(screen.getByRole("button", { name: "Save" })).toBeEnabled();
  });

  it("makes the maps private with the rule, and says which", async () => {
    const { calls } = renderTab({
      [`GET ${PATH}/maps`]: onMaps([CITY, COAST]),
      [`PUT ${PATH}/permissions/r-viewer`]: {
        body: {
          permission: permission({ rowFilter: WEST }),
          publicMaps: [],
          madePrivate: [CITY, COAST],
        },
      },
    });
    await save();
    await userEvent.click(
      await screen.findByRole("button", { name: "Make 2 maps private and save" }),
    );
    expect(await screen.findByText("The rule is saved. Private now: City, Coast.")).toBeVisible();
    expect(puts(calls)).toMatchObject([{ publicMaps: "makePrivate" }]);
    expect(screen.queryByText(/still show every row/)).toBeNull();
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
  });

  it("leaves them public when the person says so, and goes on naming them", async () => {
    const { calls } = renderTab({
      [`GET ${PATH}/maps`]: onMaps([CITY]),
      [`PUT ${PATH}/permissions/r-viewer`]: {
        body: { permission: permission({ rowFilter: WEST }), publicMaps: [CITY], madePrivate: [] },
      },
    });
    await save();
    const dialog = await screen.findByRole("alertdialog", {
      name: "Everyone still sees every row on a public map",
    });
    expect(dialog).toHaveTextContent(
      "This public map shows every row of this layer to everyone: City.",
    );
    expect(dialog).toHaveTextContent("If you leave it public, everyone still sees all rows there");
    expect(dialog).not.toHaveTextContent(/These public maps|them/);
    expect(
      within(dialog).getByRole("button", { name: "Make this map private and save" }),
    ).toBeInTheDocument();
    // The main action first, then the other way on, then Cancel.
    expect(
      within(dialog)
        .getAllByRole("button")
        .map((b) => b.textContent),
    ).toEqual(["Make this map private and save", "Save and leave public", "Cancel"]);
    await userEvent.click(within(dialog).getByRole("button", { name: "Save and leave public" }));
    const link = await screen.findByRole("link", { name: "City" });
    expect(link.parentElement).toHaveTextContent("These public maps still show every row: City.");
    expect(puts(calls)).toMatchObject([{ publicMaps: "keep" }]);
  });

  it("counts the maps the person can't open, and offers the same", async () => {
    renderTab({ [`GET ${PATH}/maps`]: onMaps([CITY], 2) });
    await save();
    const dialog = await screen.findByRole("alertdialog");
    expect(dialog).toHaveTextContent("everyone: City and 2 maps you can't open.");
    expect(dialog).toHaveTextContent("If you leave them public");
    expect(
      within(dialog).getByRole("button", { name: "Make 3 maps private and save" }),
    ).toBeInTheDocument();
  });

  it("asks too when the maps can't be looked up", async () => {
    const { calls } = renderTab({
      [`GET ${PATH}/maps`]: { status: 500, body: { error: "internal", message: "no" } },
      [`PUT ${PATH}/permissions/r-viewer`]: {
        body: { permission: permission({ rowFilter: WEST }), publicMaps: [], madePrivate: [] },
      },
    });
    await save();
    const dialog = await screen.findByRole("alertdialog");
    expect(dialog).toHaveTextContent(
      "The public maps that show this layer could not be looked up. If there are any, they show every row to everyone.",
    );
    await userEvent.click(
      within(dialog).getByRole("button", { name: "Make them private and save" }),
    );
    await waitFor(() => expect(puts(calls)).toMatchObject([{ publicMaps: "makePrivate" }]));
  });

  it("asks nothing without such a map, or for a team that reads the whole layer", async () => {
    const { calls } = renderTab({
      [`PUT ${PATH}/permissions/r-viewer`]: {
        body: { permission: permission({ rowFilter: WEST }), publicMaps: [] },
      },
      [`PUT ${PATH}/permissions/r-staff`]: { body: { permission: permission({ id: "p2" }) } },
    });
    await save();
    await waitFor(() => expect(puts(calls)).toHaveLength(1));
    expect(puts(calls)[0]).not.toHaveProperty("publicMaps");
    expect(screen.queryByRole("alertdialog")).toBeNull();

    const before = calls.filter((call) => call.path.endsWith("/maps")).length;
    await userEvent.click(await screen.findByRole("button", { name: "Edit access of Staff" }));
    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(puts(calls)).toHaveLength(2));
    expect(puts(calls)[1]).not.toHaveProperty("publicMaps");
    expect(calls.filter((call) => call.path.endsWith("/maps")).length).toBe(before);
  });

  it("shows the server's refusal in the editor, with the dialog closed", async () => {
    renderTab({
      [`GET ${PATH}/maps`]: onMaps([CITY]),
      [`PUT ${PATH}/permissions/r-viewer`]: {
        status: 409,
        body: {
          error: "row_rule_not_allowed",
          message: "A build of this layer is queued or running.",
          reason: "build_active",
        },
      },
    });
    await save();
    await userEvent.click(
      await screen.findByRole("button", { name: "Make this map private and save" }),
    );
    expect(await screen.findByText(/A build is running\./)).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
  });
});

describe("a row rule on a layer that others are made from (D-253)", () => {
  const WEST = { attr: "region", op: "eq", value: "West" } as const;
  const MADE = { id: "m1", slug: "near", title: "Near the coast" };
  const start = async () => {
    await userEvent.click(await screen.findByRole("button", { name: "Edit access of Guests" }));
    await userEvent.click(screen.getByRole("radio", { name: /Rows matching a rule/ }));
    await userEvent.type(screen.getByRole("textbox", { name: "Value" }), "West");
    await userEvent.click(screen.getByRole("button", { name: "Save" }));
  };
  const maps = { body: { maps: [], otherMaps: 0, otherOpening: 0 } };

  it("names them before it stores the rule, and afterwards", async () => {
    const { calls } = renderTab({
      [`GET ${PATH}/maps`]: maps,
      [`GET ${PATH}/made-layers`]: { body: { layers: [MADE] } },
      [`PUT ${PATH}/permissions/r-guest`]: {
        body: { permission: permission({ rowFilter: WEST }), publicMaps: [], madeLayers: [MADE] },
      },
    });
    await start();
    const dialog = await screen.findByRole("alertdialog", {
      name: "Layers made from this one keep every row",
    });
    expect(dialog).toHaveTextContent(
      "This layer was made from it and still holds every row: Near the coast. It is no longer made again.",
    );
    expect(calls.some((call) => call.method === "PUT")).toBe(false);
    await userEvent.click(within(dialog).getByRole("button", { name: "Save the rule" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(calls.filter((call) => call.method === "PUT")).toHaveLength(1);
    expect(await screen.findByRole("link", { name: "Near the coast" })).toHaveAttribute(
      "href",
      "/layers/m1",
    );
  });

  it("asks nothing when none is made from it", async () => {
    const { calls } = renderTab({
      [`GET ${PATH}/maps`]: maps,
      [`GET ${PATH}/made-layers`]: { body: { layers: [] } },
      [`PUT ${PATH}/permissions/r-guest`]: {
        body: { permission: permission({ rowFilter: WEST }), publicMaps: [], madeLayers: [] },
      },
    });
    await start();
    await waitFor(() => expect(calls.some((call) => call.method === "PUT")).toBe(true));
    expect(screen.queryByRole("alertdialog")).toBeNull();
  });
});

describe("Permissions tab", () => {
  it("names the public maps a new row rule doesn't reach (D-170)", async () => {
    const saved = permission({ rowFilter: { attr: "region", op: "eq", value: "West" } });
    renderTab({
      [`PUT ${PATH}/permissions/r-viewer`]: {
        body: {
          permission: saved,
          publicMaps: [
            { id: "m1", slug: "city", title: "City" },
            { id: "m2", slug: "coast", title: "Coast" },
          ],
        },
      },
    });
    await userEvent.click(await screen.findByRole("button", { name: "Edit access of Viewer" }));
    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    const link = await screen.findByRole("link", { name: "City" });
    expect(link).toHaveAttribute("href", "/maps/m1");
    expect(link.parentElement).toHaveTextContent(
      "These public maps still show every row: City, Coast.",
    );
  });

  it("lists every team with its access, the rule in words", async () => {
    renderTab();
    const table = await teams();
    expect(
      within(table.getByRole("row", { name: "Viewer" })).getByText(/where region is “West”/),
    ).toBeInTheDocument();
    expect(
      within(table.getByRole("row", { name: "Staff" })).getByText("Whole layer"),
    ).toBeInTheDocument();
    expect(
      within(table.getByRole("row", { name: "Guests" })).getByText("No access"),
    ).toBeInTheDocument();
    expect(table.queryByRole("row", { name: "Admin" })).not.toBeInTheDocument();
  });

  it("says a rule's time in the reader's zone in the Teams table", async () => {
    const seen = {
      ...layer,
      attributes: [...layer.attributes, { name: "seen", type: "timestamp with time zone" }],
    };
    const stored = "2026-05-01T05:00:00Z";
    const at = new Date(stored);
    const two = (n: number) => String(n).padStart(2, "0");
    const local = `${at.getFullYear()}-${two(at.getMonth() + 1)}-${two(at.getDate())} ${two(at.getHours())}:${two(at.getMinutes())}`;
    const words = `seen ≥ “${local}” (times in ${readerTimeZone()})`;
    renderTab({
      [`GET ${PATH}`]: { body: { layer: seen } },
      [`GET ${PATH}/permissions`]: {
        body: {
          ...PERMISSIONS,
          permissions: [
            permission({
              rowFilter: { attr: "seen", op: "ge", value: stored },
              rowFilterText: `seen ≥ “${stored}”`,
            }),
          ],
        },
      },
    });
    const table = await teams();
    const row = within(table.getByRole("row", { name: "Viewer" }));
    expect(row.getByText(`where ${words}`)).toBeInTheDocument();
    expect(row.queryByText(/05:00:00Z/)).not.toBeInTheDocument();
  });

  it("marks a rule that no longer fits the table's columns (D-132)", async () => {
    renderTab({
      [`GET ${PATH}/permissions`]: {
        body: {
          ...PERMISSIONS,
          permissions: [
            permission({
              rowFilter: { attr: "region", op: "eq", value: "West" },
              rowFilterText: "region is “West”",
              ruleFits: false,
            }),
          ],
        },
      },
    });
    const table = await teams();
    const viewer = within(table.getByRole("row", { name: "Viewer" }));
    expect(viewer.getByText("No longer fits").closest("[title]")).toHaveAttribute(
      "title",
      expect.stringContaining("refresh the layer to remove it"),
    );
    expect(
      within(table.getByRole("row", { name: "Staff" })).queryByText("No longer fits"),
    ).not.toBeInTheDocument();
  });

  it("builds a rule, checks it as you type, says it in words and saves it", async () => {
    const { calls } = renderTab({
      [`PUT ${PATH}/permissions/r-guest`]: ({ body }) => ({
        body: { permission: permission({ id: "p3", teamId: "r-guest", rowFilter: body as never }) },
      }),
    });
    await userEvent.click((await teams()).getByRole("button", { name: "Edit access of Guests" }));
    const editor = within(await screen.findByRole("region", { name: "Access of Guests" }));
    await userEvent.click(editor.getByRole("radio", { name: /Rows matching a rule/ }));

    // The first condition starts on the first attribute.
    expect(editor.getByRole("combobox", { name: "Attribute" })).toHaveTextContent("region");
    await userEvent.type(editor.getByLabelText("Value"), "West");
    expect(editor.getByTestId("rule-words")).toHaveTextContent(
      "Guests reads only rows where region is “West”.",
    );

    await userEvent.click(editor.getByRole("button", { name: "Add condition" }));
    const attributes = editor.getAllByRole("combobox", { name: "Attribute" });
    await chooseOption(attributes[1] as HTMLElement, "population");
    const operators = editor.getAllByRole("combobox", { name: "Operator" });
    // Text operators like "contains" are not offered on a number.
    await userEvent.click(operators[1] as HTMLElement);
    expect(await screen.findByRole("option", { name: "≥" })).toBeInTheDocument();
    expect(screen.queryByRole("option", { name: "contains" })).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole("option", { name: "≥" }));
    await userEvent.type(editor.getAllByLabelText("Value")[1] as HTMLElement, "lots");
    expect(editor.getByText("Value must be a number")).toBeInTheDocument();
    expect(editor.getByTestId("rule-words")).toHaveTextContent("Fix the problems above");
    expect(editor.getByRole("button", { name: "Save" })).toBeDisabled();

    const value = editor.getAllByLabelText("Value")[1] as HTMLElement;
    await userEvent.clear(value);
    await userEvent.type(value, "1000");
    expect(editor.queryByText("Value must be a number")).not.toBeInTheDocument();
    expect(editor.getByTestId("rule-words")).toHaveTextContent(
      "Guests reads only rows where region is “West” and population ≥ 1000.",
    );

    await chooseOption(editor.getByRole("combobox", { name: "Rows match" }), "any of these");
    expect(editor.getByTestId("rule-words")).toHaveTextContent(
      "region is “West” or population ≥ 1000",
    );

    await userEvent.click(editor.getByRole("button", { name: "Save" }));
    await vi.waitFor(() =>
      expect(screen.queryByRole("region", { name: "Access of Guests" })).not.toBeInTheDocument(),
    );
    const put = calls.find((call) => call.method === "PUT");
    expect(put?.body).toEqual({
      rowFilter: {
        any: [
          { attr: "region", op: "eq", value: "West" },
          { attr: "population", op: "ge", value: 1000 },
        ],
      },
      export: false,
      write: false,
      manage: false,
    });
  });

  it("shows an area on a map and checks the pasted GeoJSON", async () => {
    renderTab();
    await userEvent.click((await teams()).getByRole("button", { name: "Edit access of Guests" }));
    const editor = within(await screen.findByRole("region", { name: "Access of Guests" }));
    await userEvent.click(editor.getByRole("radio", { name: /Rows matching a rule/ }));
    await userEvent.click(editor.getByRole("button", { name: "Remove condition" }));
    await userEvent.click(editor.getByRole("button", { name: "Add area" }));
    const area = editor.getByLabelText(/The geometry intersects this area/);
    await userEvent.click(area);
    await userEvent.paste("not json");
    expect(editor.getByText("This is not valid JSON.")).toBeInTheDocument();
    await userEvent.clear(area);
    await userEvent.click(area);
    await userEvent.paste(
      JSON.stringify({
        type: "Feature",
        properties: {},
        geometry: {
          type: "Polygon",
          coordinates: [
            [
              [0, 0],
              [1, 0],
              [1, 1],
              [0, 0],
            ],
          ],
        },
      }),
    );
    expect(await screen.findByTestId("area-map")).toBeInTheDocument();
    expect(editor.getByTestId("rule-words")).toHaveTextContent(
      "Guests reads only rows where the geometry intersects the given area.",
    );
  });

  it("puts the server's invalid_row_rule errors next to their conditions", async () => {
    renderTab({
      [`PUT ${PATH}/permissions/r-viewer`]: {
        status: 400,
        body: {
          error: "invalid_row_rule",
          message: "The rule is not valid.",
          errors: [{ path: "all[0].attr", message: "“region” is not an attribute of this layer" }],
        },
      },
    });
    await userEvent.click((await teams()).getByRole("button", { name: "Edit access of Viewer" }));
    const editor = within(await screen.findByRole("region", { name: "Access of Viewer" }));
    expect(editor.getByRole("radio", { name: /Rows matching a rule/ })).toBeChecked();
    expect(editor.getByLabelText("Value")).toHaveValue("West");
    await userEvent.click(editor.getByRole("button", { name: "Save" }));
    expect(
      await editor.findByText("Attribute “region” is not an attribute of this layer"),
    ).toBeInTheDocument();
    expect(editor.getByRole("alert")).toHaveTextContent("The server refused the rule.");
  });

  it("disables rules with the reason when the layer is not live", async () => {
    renderTab({
      [`GET ${PATH}/permissions`]: {
        body: { ...PERMISSIONS, rowRules: { allowed: false, reason: "not_live" } },
      },
    });
    const table = await teams();
    expect(table.getByText(/Row rules apply in live mode only/)).toBeInTheDocument();
    await userEvent.click(table.getByRole("button", { name: "Edit access of Guests" }));
    const editor = within(await screen.findByRole("region", { name: "Access of Guests" }));
    const rule = editor.getByRole("radio", { name: /Rows matching a rule/ });
    expect(rule).toHaveAttribute("aria-disabled", "true");
    expect(rule.closest("label")).toHaveTextContent("Row rules apply in live mode only.");
    expect(editor.getByRole("radio", { name: /Whole layer/ })).not.toHaveAttribute(
      "aria-disabled",
      "true",
    );
  });

  it("has an Export checkbox per team, only with read, saved with the team's rule", async () => {
    const { calls } = renderTab({
      [`GET ${PATH}/permissions`]: {
        body: {
          ...PERMISSIONS,
          permissions: [
            permission({
              rowFilter: { attr: "region", op: "eq", value: "West" },
              rowFilterText: "region is “West”",
            }),
            permission({ id: "p2", teamId: "r-staff", teamName: "Staff", export: true }),
          ],
        },
      },
      [`PUT ${PATH}/permissions/r-viewer`]: ({ body }) => ({
        body: { permission: permission(body as never) },
      }),
    });
    const table = await teams();
    const viewer = within(table.getByRole("row", { name: "Viewer" })).getByRole("checkbox", {
      name: "Viewer may export",
    });
    expect(viewer).not.toBeChecked();
    expect(viewer).not.toHaveAttribute("aria-disabled", "true");
    expect(
      within(table.getByRole("row", { name: "Staff" })).getByRole("checkbox", {
        name: "Staff may export",
      }),
    ).toBeChecked();
    expect(
      within(table.getByRole("row", { name: "Guests" })).getByRole("checkbox", {
        name: "Guests may export",
      }),
    ).toHaveAttribute("aria-disabled", "true");
    expect(table.getByText(/Exports use the team's row rule/)).toBeInTheDocument();

    await userEvent.click(viewer);
    await vi.waitFor(() =>
      expect(calls.find((call) => call.method === "PUT")?.body).toEqual({
        rowFilter: { attr: "region", op: "eq", value: "West" },
        export: true,
        write: false,
        manage: false,
      }),
    );
  });

  it("keeps the export permission when the access is edited", async () => {
    const { calls } = renderTab({
      [`GET ${PATH}/permissions`]: {
        body: {
          ...PERMISSIONS,
          permissions: [
            permission({ id: "p2", teamId: "r-staff", teamName: "Staff", export: true }),
          ],
        },
      },
      [`PUT ${PATH}/permissions/r-staff`]: { body: { permission: permission({ id: "p2" }) } },
    });
    await userEvent.click((await teams()).getByRole("button", { name: "Edit access of Staff" }));
    const editor = within(await screen.findByRole("region", { name: "Access of Staff" }));
    await userEvent.click(editor.getByRole("button", { name: "Save" }));
    await vi.waitFor(() =>
      expect(calls.find((call) => call.method === "PUT")?.body).toEqual({
        rowFilter: null,
        export: true,
        write: false,
        manage: false,
      }),
    );
  });

  it("has a Can edit checkbox per team, only with read, keeping export", async () => {
    const { calls } = renderTab({
      [`GET ${PATH}`]: { body: { layer: { ...layer, editBlock: null } } },
      [`GET ${PATH}/permissions`]: {
        body: {
          ...PERMISSIONS,
          permissions: [
            permission({
              rowFilter: { attr: "region", op: "eq", value: "West" },
              rowFilterText: "region is “West”",
              export: true,
            }),
            permission({
              id: "p2",
              teamId: "r-staff",
              teamName: "Staff",
              write: true,
              manage: false,
            }),
          ],
        },
      },
      [`PUT ${PATH}/permissions/r-viewer`]: ({ body }) => ({
        body: { permission: permission(body as never) },
      }),
    });
    const table = await teams();
    expect(table.getByRole("columnheader", { name: "Can edit" })).toBeInTheDocument();
    const viewer = within(table.getByRole("row", { name: "Viewer" })).getByRole("checkbox", {
      name: "Viewer may edit",
    });
    expect(viewer).not.toBeChecked();
    expect(viewer).not.toHaveAttribute("aria-disabled", "true");
    expect(
      within(table.getByRole("row", { name: "Staff" })).getByRole("checkbox", {
        name: "Staff may edit",
      }),
    ).toBeChecked();
    expect(
      within(table.getByRole("row", { name: "Guests" })).getByRole("checkbox", {
        name: "Guests may edit",
      }),
    ).toHaveAttribute("aria-disabled", "true");
    expect(
      table.getByText(
        /limited to the rows this team reads. Editing also needs the Editor role or above/,
      ),
    ).toBeInTheDocument();
    expect(table.queryByText(/no features to edit/)).not.toBeInTheDocument();

    await userEvent.click(viewer);
    await vi.waitFor(() =>
      expect(calls.find((call) => call.method === "PUT")?.body).toEqual({
        rowFilter: { attr: "region", op: "eq", value: "West" },
        export: true,
        write: true,
        manage: false,
      }),
    );
  });

  it.each([
    ["locked", true],
    ["paused", false],
    [null, false],
  ] as const)("Can edit on a registered table: %s", async (editBlock, off) => {
    renderTab({
      [`GET ${PATH}`]: { body: { layer: { ...layer, editBlock } } },
      [`GET ${PATH}/permissions`]: {
        body: {
          ...PERMISSIONS,
          permissions: [
            permission({}),
            permission({ id: "p2", teamId: "r-staff", teamName: "Staff", write: true }),
          ],
        },
      },
    });
    const table = await teams();
    const box = (team: string) =>
      within(table.getByRole("row", { name: team })).getByRole("checkbox", {
        name: `${team} may edit`,
      });
    if (off) expect(box("Viewer")).toHaveAttribute("aria-disabled", "true");
    else expect(box("Viewer")).not.toHaveAttribute("aria-disabled", "true");
    // A team that has it keeps it, and can lose it.
    expect(box("Staff")).toBeChecked();
    expect(box("Staff")).not.toHaveAttribute("aria-disabled", "true");
    expect(table.queryAllByText(/This table is locked/)).toHaveLength(off ? 1 : 0);
    expect(table.queryAllByRole("link", { name: "Open Editing" })).toHaveLength(off ? 1 : 0);
  });

  it("turns Can edit off with a note on a layer that cannot be edited", async () => {
    renderTab({
      [`GET ${PATH}`]: { body: { layer: { ...layer, editBlock: "not_upload" } } },
      [`GET ${PATH}/permissions`]: {
        body: {
          ...PERMISSIONS,
          permissions: [
            permission({}),
            permission({
              id: "p2",
              teamId: "r-staff",
              teamName: "Staff",
              write: true,
              manage: false,
            }),
          ],
        },
      },
    });
    const table = await teams();
    const viewer = within(table.getByRole("row", { name: "Viewer" })).getByRole("checkbox", {
      name: "Viewer may edit",
    });
    expect(viewer).toHaveAttribute("aria-disabled", "true");
    // The reason shows in a tooltip on the box (the note under the table says it in a sentence).
    await userEvent.hover(viewer.parentElement as HTMLElement);
    expect(
      await screen.findByText("Rasters and remote layers have no features to edit."),
    ).toBeInTheDocument();
    // A team that has write already can still lose it.
    expect(
      within(table.getByRole("row", { name: "Staff" })).getByRole("checkbox", {
        name: "Staff may edit",
      }),
    ).not.toHaveAttribute("aria-disabled", "true");
    expect(
      table.getByText(/Rasters and remote layers have no features to edit\./),
    ).toBeInTheDocument();
    // Export is not affected.
    expect(
      within(table.getByRole("row", { name: "Viewer" })).getByRole("checkbox", {
        name: "Viewer may export",
      }),
    ).not.toHaveAttribute("aria-disabled", "true");
  });

  it("keeps the edit permission when the access is edited", async () => {
    const { calls } = renderTab({
      [`GET ${PATH}/permissions`]: {
        body: {
          ...PERMISSIONS,
          permissions: [
            permission({
              id: "p2",
              teamId: "r-staff",
              teamName: "Staff",
              write: true,
              manage: false,
            }),
          ],
        },
      },
      [`PUT ${PATH}/permissions/r-staff`]: { body: { permission: permission({ id: "p2" }) } },
    });
    await userEvent.click((await teams()).getByRole("button", { name: "Edit access of Staff" }));
    const editor = within(await screen.findByRole("region", { name: "Access of Staff" }));
    await userEvent.click(editor.getByRole("button", { name: "Save" }));
    await vi.waitFor(() =>
      expect(calls.find((call) => call.method === "PUT")?.body).toEqual({
        rowFilter: null,
        export: false,
        write: true,
        manage: false,
      }),
    );
  });

  it("gives whole-layer read and removes access", async () => {
    const { calls } = renderTab({
      [`PUT ${PATH}/permissions/r-guest`]: { body: { permission: permission({ id: "p4" }) } },
      [`DELETE ${PATH}/permissions/r-staff`]: { status: 204 },
    });
    await userEvent.click((await teams()).getByRole("button", { name: "Edit access of Guests" }));
    let editor = within(await screen.findByRole("region", { name: "Access of Guests" }));
    await userEvent.click(editor.getByRole("radio", { name: /Whole layer/ }));
    await userEvent.click(editor.getByRole("button", { name: "Save" }));
    await vi.waitFor(() =>
      expect(calls.find((call) => call.method === "PUT")?.body).toEqual({
        rowFilter: null,
        export: false,
        write: false,
        manage: false,
      }),
    );

    await userEvent.click((await teams()).getByRole("button", { name: "Edit access of Staff" }));
    editor = within(await screen.findByRole("region", { name: "Access of Staff" }));
    await userEvent.click(editor.getByRole("radio", { name: /No access/ }));
    await userEvent.click(editor.getByRole("button", { name: "Save" }));
    await vi.waitFor(() =>
      expect(
        calls.some(
          (call) => call.method === "DELETE" && call.path === `${PATH}/permissions/r-staff`,
        ),
      ).toBe(true),
    );
  });

  it("previews the layer as a team with a token for that team and layer", async () => {
    const { calls } = renderTab({ "POST /api/tile-tokens": tokenRoute() });
    const viewAs = within(await screen.findByRole("region", { name: "View as a team" }));
    await chooseOption(viewAs.getByRole("combobox", { name: "Team" }), "Viewer");
    expect(await viewAs.findByTestId("layer-map")).toHaveTextContent(
      "as team (Viewer cannot read this layer)",
    );
    await vi.waitFor(() =>
      expect(calls.find((call) => call.path === "/api/tile-tokens")?.body).toEqual({
        asTeam: "r-viewer",
        layers: [layer.id],
      }),
    );
  });

  it("says what kartaCMS controls for an unproxied remote layer (D-096)", async () => {
    const remote = {
      ...layer,
      kind: "raster" as const,
      sourceType: "remote" as const,
      sourceSchema: null,
      sourceTable: null,
      remote: { protocol: "xyz" as const, proxy: false },
    };
    renderTab({
      [`GET ${PATH}`]: { body: { layer: remote } },
      [`GET ${PATH}/permissions`]: {
        body: { ...PERMISSIONS, rowRules: { allowed: false, reason: "not_vector" } },
      },
    });
    const table = await teams();
    expect(table.getByText(/This layer is not proxied/)).toBeInTheDocument();
    expect(table.getByText(/Row rules do not apply to remote layers/)).toBeInTheDocument();
  });

  it("leaves the note out for a proxied remote layer", async () => {
    const remote = {
      ...layer,
      sourceType: "remote" as const,
      remote: { protocol: "xyz" as const, proxy: true },
    };
    renderTab({ [`GET ${PATH}`]: { body: { layer: remote } } });
    const table = await teams();
    expect(table.queryByText(/This layer is not proxied/)).not.toBeInTheDocument();
  });
});
