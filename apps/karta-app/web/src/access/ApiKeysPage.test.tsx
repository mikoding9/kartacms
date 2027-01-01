import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ApiKey } from "../api/types.ts";
import { renderAt, type StubRoutes, stubFetch } from "../test/utils.tsx";
import { chooseOption } from "../ui/testing.ts";
import { ApiKeysPage, keysUrl } from "./ApiKeysPage.tsx";

const user = vi.hoisted(() => ({ canAdminister: true, edits: false }));
vi.mock("../auth/RequireSession.tsx", () => ({
  useCurrentUser: () => ({
    id: "u1",
    email: "a@example.org",
    name: "A",
    role: user.canAdminister ? "admin" : "viewer",
    abilities: user.canAdminister
      ? ["administer", "manage_layers", "edit_features"]
      : user.edits
        ? ["edit_features"]
        : [],
    teams: user.canAdminister ? [] : [{ id: "t-field", name: "Field" }],
  }),
}));

beforeEach(() => {
  user.canAdminister = true;
  user.edits = false;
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
    access: "read",
    status: "active",
    createdAt: "2026-12-01T10:00:00Z",
    expiresAt: "2027-03-01T10:00:00Z",
    revokedAt: null,
    lastUsedAt: null,
    ...overrides,
  };
}

const MAP_KEY = makeKey({ lastUsedAt: new Date(Date.now() - 2 * 3_600_000).toISOString() });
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
    // Neither an end nor, so far, a use.
    expect(personal.getAllByText("Never")).toHaveLength(2);
    expect(mapKey.getByText("2 hours ago")).toBeInTheDocument();

    expect(within(row("Old script")).getByText(/it reads nothing/)).toBeInTheDocument();
  });

  it("filters by kind and status", async () => {
    const { calls } = renderPage();
    await screen.findByRole("row", { name: "Partner site" });
    await chooseOption(screen.getByRole("combobox", { name: "Kind" }), "Personal keys");
    await waitFor(() =>
      expect(calls.at(-1)?.url).toBe("/api/api-keys?kind=personal&status=active"),
    );
    await chooseOption(screen.getByRole("combobox", { name: "Status" }), "Status: all");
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
    const sent = calls.find((call) => call.method === "POST")?.body as { expiresAt: string };
    expect(sent).toMatchObject({ name: "QGIS desktop", access: "read" });
    // It ends unless asked otherwise (D-198).
    expect(Math.round((Date.parse(sent.expiresAt) - Date.now()) / 86_400_000)).toBe(90);
    expect(within(dialog).getByRole("textbox", { name: "Try it in a terminal" })).toHaveValue(
      `curl -H "Authorization: Bearer ${SECRET}" ${window.location.origin}/api/layers`,
    );
    const guide = within(dialog).getByRole("link", { name: /API reference/ });
    expect(guide).toHaveAttribute("href", "/docs/api");
    expect(guide).toHaveAttribute("target", "_blank");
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

  async function openDialog() {
    await userEvent.click(await screen.findByRole("button", { name: "New personal key" }));
    return within(await screen.findByRole("dialog", { name: "New personal key" }));
  }

  it("makes a key that writes, which must expire: 90 days unless changed (D-172)", async () => {
    let refuse = true;
    const { calls } = renderPage({
      "POST /api/api-keys": () =>
        refuse
          ? {
              status: 422,
              body: { error: "expiry_too_late", message: "It must expire within a year." },
            }
          : { status: 201, body: { key: { ...PERSONAL, access: "write" }, secret: SECRET } },
    });
    const dialog = await openDialog();
    expect(dialog.getByRole("radio", { name: "Read" })).toBeChecked();
    expect(dialog.getByRole("combobox", { name: "Expires" })).toHaveTextContent("In 90 days");
    expect(dialog.getByText(/No key can manage people, teams, permissions/)).toBeInTheDocument();
    await userEvent.type(dialog.getByRole("textbox", { name: "Name" }), "Nightly load");
    await userEvent.click(dialog.getByRole("radio", { name: "Read and write" }));
    const expires = dialog.getByRole("combobox", { name: "Expires" });
    expect(expires).toHaveTextContent("In 90 days");
    expect(dialog.queryByText(/With your role/)).toBeNull();
    await userEvent.click(expires);
    await screen.findByRole("option", { name: "In 1 year" });
    expect(screen.queryByRole("option", { name: "Never" })).toBeNull();
    await userEvent.keyboard("{Escape}");

    await userEvent.click(dialog.getByRole("button", { name: "Create key" }));
    expect(await dialog.findByText("It must expire within a year.")).toBeInTheDocument();
    expect(dialog.getByRole("combobox", { name: "Expires" })).toBeInvalid();
    refuse = false;
    await userEvent.click(dialog.getByRole("button", { name: "Create key" }));
    expect(await dialog.findByRole("textbox", { name: "Key" })).toHaveValue(SECRET);
    const sent = calls.filter((call) => call.method === "POST").at(-1)?.body as {
      access: string;
      expiresAt: string;
    };
    expect(sent.access).toBe("write");
    const days = (Date.parse(sent.expiresAt) - Date.now()) / 86_400_000;
    expect(Math.round(days)).toBe(90);
  });

  it("says how little a key that writes adds for a viewer, and not for an editor", async () => {
    user.canAdminister = false;
    const { unmount } = renderPage();
    let dialog = await openDialog();
    await userEvent.click(dialog.getByRole("radio", { name: "Read and write" }));
    expect(
      dialog.getByText("With your role, this key could change only your own maps and exports."),
    ).toBeInTheDocument();
    unmount();
    user.edits = true;
    renderPage();
    dialog = await openDialog();
    await userEvent.click(dialog.getByRole("radio", { name: "Read and write" }));
    expect(dialog.queryByText(/With your role/)).toBeNull();
  });

  it("shows the access, and which keys that write run out or have", async () => {
    const inDays = (days: number) => new Date(Date.now() + days * 86_400_000).toISOString();
    const write = { ...PERSONAL, access: "write" } as const;
    const { calls } = renderPage({
      "GET /api/api-keys": ({ url }: { url: string }) => ({
        body: {
          keys: url.includes("status=expired")
            ? [
                { ...write, id: "x1", name: "Old load", status: "expired", expiresAt: inDays(-3) },
                { ...write, id: "x2", name: "Ancient", status: "expired", expiresAt: inDays(-90) },
                { ...PERSONAL, id: "x3", name: "Reader", status: "expired", expiresAt: inDays(-3) },
              ]
            : [
                { ...write, name: "Soon", expiresAt: inDays(4.5) },
                { ...write, id: "k5", name: "Later", expiresAt: inDays(60) },
                { ...PERSONAL, id: "k6", name: "Reads", expiresAt: inDays(4.5) },
              ],
        },
      }),
    });
    const soon = within(await screen.findByRole("row", { name: "Soon" }));
    expect(soon.getByText("Read and write")).toBeInTheDocument();
    expect(soon.getByText("Expires in 5 days")).toBeInTheDocument();
    expect(within(row("Later")).queryByText(/Expires in/)).toBeNull();
    expect(within(row("Reads")).getByText("Read")).toBeInTheDocument();
    expect(within(row("Reads")).queryByText(/Expires in/)).toBeNull();
    const notice = await screen.findByText(/A key that writes has expired: “Old load”\./);
    expect(notice).not.toHaveTextContent(/Ancient|Reader/);
    await userEvent.click(screen.getByRole("button", { name: "Show expired keys" }));
    expect(await screen.findByRole("row", { name: "Old load" })).toBeInTheDocument();
    expect(screen.queryByText(/A key that writes has expired/)).toBeNull();
    expect(calls.some((call) => call.url === "/api/api-keys?status=expired")).toBe(true);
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

  it("has a text for an AI agent, with where to begin and without a key (D-244)", async () => {
    renderPage();
    const text = await screen.findByRole<HTMLTextAreaElement>("textbox", {
      name: "Text for your agent",
    });
    expect(text.value).toContain(`${window.location.origin}/llms.txt`);
    expect(text.value).not.toContain("karta_");
    expect(screen.getByRole("button", { name: "Copy text for your agent" })).toBeEnabled();
  });
});
