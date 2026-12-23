import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ApiKey } from "../api/types.ts";
import { renderAt, type StubRoutes, stubFetch } from "../test/utils.tsx";
import { chooseOption } from "../ui/testing.ts";
import { ApiKeysPage, keysUrl } from "./ApiKeysPage.tsx";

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

const SECRET = `karta_zyxwvuts76_${"D".repeat(43)}`;

function makeKey(overrides: Partial<ApiKey> = {}): ApiKey {
  return {
    id: "k1",
    name: "Partner site",
    kind: "map",
    map: { id: "m1", slug: "city", title: "City" },
    user: { id: "u1", name: "Ada", email: "ada@example.org" },
    prefix: "abcdefgh23",
    status: "active",
    createdAt: "2026-12-01T10:00:00Z",
    expiresAt: "2027-03-01T10:00:00Z",
    revokedAt: null,
    ...overrides,
  };
}

const MAP_KEY = makeKey();
const PERSONAL = makeKey({
  id: "k2",
  name: "QGIS laptop",
  kind: "personal",
  map: null,
  prefix: "qrstuvwx45",
  expiresAt: null,
});
const ORPHAN = makeKey({ id: "k3", name: "Old script", kind: "personal", map: null, user: null });

function renderPage(routes: StubRoutes = {}) {
  const stub = stubFetch({
    "GET /api/api-keys": { body: { keys: [MAP_KEY, PERSONAL, ORPHAN] } },
    ...routes,
  });
  return { ...stub, ...renderAt("/access/api-keys", <ApiKeysPage />) };
}

const row = (name: string) => screen.getByRole("row", { name });

describe("ApiKeysPage", () => {
  it("builds the list URL from the filters", () => {
    expect(keysUrl("", "")).toBe("/api/api-keys");
    expect(keysUrl("map", "active")).toBe("/api/api-keys?kind=map&status=active");
  });

  it("lists active keys by default with their map or owner", async () => {
    const { calls } = renderPage();
    await screen.findByRole("row", { name: "Partner site" });
    expect(calls[0]?.url).toBe("/api/api-keys?status=active");

    const mapKey = within(row("Partner site"));
    expect(mapKey.getByText("Map")).toBeInTheDocument();
    expect(mapKey.getByRole("link", { name: "City" })).toHaveAttribute("href", "/maps/m1");
    expect(mapKey.getByText("karta_abcdefgh23_…")).toBeInTheDocument();
    expect(mapKey.getByText("Active")).toBeInTheDocument();

    const personal = within(row("QGIS laptop"));
    expect(personal.getByText("Personal")).toBeInTheDocument();
    expect(personal.getByText("Ada")).toBeInTheDocument();
    expect(personal.getByText("Never")).toBeInTheDocument();

    expect(within(row("Old script")).getByText(/it reads nothing/)).toBeInTheDocument();
  });

  it("filters by kind and status", async () => {
    const { calls } = renderPage();
    await screen.findByRole("row", { name: "Partner site" });
    await chooseOption(screen.getByRole("combobox", { name: "Kind" }), "Personal keys");
    await waitFor(() =>
      expect(calls.at(-1)?.url).toBe("/api/api-keys?kind=personal&status=active"),
    );
    await chooseOption(screen.getByRole("combobox", { name: "Status" }), "All statuses");
    await waitFor(() => expect(calls.at(-1)?.url).toBe("/api/api-keys?kind=personal"));
  });

  it("creates a personal key and shows it once with the QGIS hint", async () => {
    const { calls } = renderPage({
      "POST /api/api-keys": ({ body }) => ({
        status: 201,
        body: { key: { ...PERSONAL, name: (body as { name: string }).name }, secret: SECRET },
      }),
    });
    await screen.findByRole("row", { name: "Partner site" });
    await userEvent.click(screen.getByRole("button", { name: "New personal key" }));
    const dialog = await screen.findByRole("dialog", { name: "New personal key" });
    await userEvent.type(within(dialog).getByRole("textbox", { name: "Name" }), "QGIS desktop");
    await userEvent.click(within(dialog).getByRole("button", { name: "Create key" }));

    expect(await within(dialog).findByRole("textbox", { name: "Key" })).toHaveValue(SECRET);
    expect(calls.find((call) => call.method === "POST")?.body).toEqual({
      name: "QGIS desktop",
      expiresAt: null,
    });
    expect(dialog).toHaveTextContent(/will not be shown again/);
    expect(within(dialog).getByRole("textbox", { name: "OGC API address" })).toHaveValue(
      `${window.location.origin}/ogc`,
    );
    expect(within(dialog).getByRole("textbox", { name: "Authorization header value" })).toHaveValue(
      `Bearer ${SECRET}`,
    );
    expect(dialog).toHaveTextContent(/\?api_key=/);
    // The list is fetched again.
    await waitFor(() =>
      expect(
        calls.filter((call) => call.path === "/api/api-keys" && call.method === "GET").length,
      ).toBeGreaterThan(1),
    );

    await userEvent.click(within(dialog).getByRole("button", { name: "Done" }));
    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: "New personal key" })).not.toBeInTheDocument(),
    );
    expect(document.body).not.toHaveTextContent(SECRET);
  });

  it("checks the chosen expiry date", async () => {
    const { calls } = renderPage();
    await screen.findByRole("row", { name: "Partner site" });
    await userEvent.click(screen.getByRole("button", { name: "New personal key" }));
    const dialog = await screen.findByRole("dialog", { name: "New personal key" });
    await userEvent.type(within(dialog).getByRole("textbox", { name: "Name" }), "Script");
    await chooseOption(within(dialog).getByRole("combobox", { name: "Expires" }), "On a date");
    await userEvent.click(within(dialog).getByRole("button", { name: "Create key" }));
    expect(within(dialog).getByText("Choose a date.")).toBeInTheDocument();
    expect(calls.some((call) => call.method === "POST")).toBe(false);
  });

  it("revokes a key after a confirmation", async () => {
    const { calls } = renderPage({
      "POST /api/api-keys/k2/revoke": { body: { key: { ...PERSONAL, status: "revoked" } } },
    });
    await screen.findByRole("row", { name: "QGIS laptop" });
    await userEvent.click(
      within(row("QGIS laptop")).getByRole("button", { name: "Revoke QGIS laptop" }),
    );
    const confirm = await screen.findByRole("alertdialog", { name: "Revoke “QGIS laptop”?" });
    expect(confirm).toHaveTextContent(/within about 5 minutes at worst, usually within seconds/);
    await userEvent.click(within(confirm).getByRole("button", { name: "Revoke key" }));
    expect(await screen.findByText(/“QGIS laptop” was revoked/)).toBeInTheDocument();
    expect(calls.some((call) => call.path === "/api/api-keys/k2/revoke")).toBe(true);
  });

  it("shows non-admins their own personal keys only", async () => {
    user.canAdminister = false;
    const { calls } = renderPage({ "GET /api/api-keys": { body: { keys: [PERSONAL] } } });
    expect(await screen.findByRole("row", { name: "QGIS laptop" })).toBeInTheDocument();
    expect(calls[0]?.url).toBe("/api/api-keys?kind=personal&status=active");
    expect(screen.queryByLabelText("Kind")).not.toBeInTheDocument();
    expect(screen.queryByRole("columnheader", { name: "Map or owner" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "New personal key" })).toBeEnabled();
    expect(screen.getByRole("button", { name: "Revoke QGIS laptop" })).toBeInTheDocument();
  });
});
