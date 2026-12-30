import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Route, Switch } from "wouter";
import { RequireSession } from "../auth/RequireSession.tsx";
import { useLastMap } from "../maps/lastMap.ts";
import { ADMIN, EDITOR, PUBLISHER, renderAt, stubFetch } from "../test/utils.tsx";
import { useTheme } from "../theme/theme.ts";
import { useUnsavedChangesGuard } from "../ui/useUnsavedChangesGuard.tsx";
import { AppShell } from "./AppShell.tsx";
import { useSidebar } from "./sidebarState.ts";

afterEach(() => vi.unstubAllGlobals());
beforeEach(() => {
  localStorage.clear();
  act(() => useSidebar.setState({ collapsed: false, editorCollapsed: true }));
  act(() => useTheme.setState({ choice: "system" }));
  act(() => useLastMap.setState({ last: null }));
});

const app = (
  <Switch>
    <Route path="/login">
      <p>Login screen</p>
    </Route>
    <Route>
      <RequireSession>
        <AppShell>
          <p>Content</p>
        </AppShell>
      </RequireSession>
    </Route>
  </Switch>
);

/** A page with something to lose. */
function Unsaved() {
  return useUnsavedChangesGuard(true).dialog;
}

describe("AppShell", () => {
  it("marks Layers active on a layer's page, without the user's name or role", async () => {
    stubFetch({ "GET /api/me": { status: 200, body: { user: ADMIN } } });
    renderAt("/layers/42", app, { toaster: false });
    const nav = await screen.findByRole("navigation", { name: "Main" });
    expect(within(nav).getByRole("link", { name: "Layers" })).toHaveAttribute(
      "aria-current",
      "page",
    );
    expect(within(nav).getByRole("link", { name: "Maps" })).not.toHaveAttribute("aria-current");
    expect(screen.queryByText("Ada Admin")).not.toBeInTheDocument();
    expect(screen.queryByText(ADMIN.email)).not.toBeInTheDocument();
  });

  it.each([
    ["/layers", true],
    ["/access/users", true],
    ["/", true],
    ["/layers/42", false],
    ["/maps/7", false],
  ])("shows the version at %s: %s", async (path, shown) => {
    stubFetch({
      "GET /api/me": { status: 200, body: { user: ADMIN } },
      "GET /api/health": { status: 200, body: { status: "ok", version: "1.2.3", email: false } },
    });
    renderAt(path, app, { toaster: false });
    await screen.findByRole("navigation", { name: "Main" });
    if (shown) {
      expect(await screen.findByRole("link", { name: "Karta 1.2.3" })).toHaveAttribute(
        "href",
        "https://github.com/mikoding9/kartacms/releases/tag/v1.2.3",
      );
    } else {
      await waitFor(() => expect(fetch).toHaveBeenCalled());
      expect(screen.queryByText("Karta 1.2.3")).not.toBeInTheDocument();
    }
  });

  it("gives admins the whole sidebar in its order (D-141)", async () => {
    stubFetch({ "GET /api/me": { status: 200, body: { user: ADMIN } } });
    renderAt("/jobs/j1", app, { toaster: false });
    const nav = await screen.findByRole("navigation", { name: "Main" });
    expect(
      within(nav)
        .getAllByRole("link")
        .map((link) => link.textContent),
    ).toEqual([
      "Maps",
      "Layers",
      "Files",
      "Jobs",
      "Basemaps",
      "Icons",
      "Fonts",
      "People",
      "Audit log",
      "API keys",
      "Catalogue",
      "Webhooks",
      "Tools",
      "Account",
      "API reference",
    ]);
    expect(within(nav).getByRole("link", { name: "Jobs" })).toHaveAttribute("aria-current", "page");
    expect(within(nav).queryByRole("list", { name: "Activity" })).toBeNull();
    expect(within(nav).getByRole("link", { name: "Layers" })).not.toHaveAttribute("aria-current");
  });

  it.each([
    ["/layers/new", ADMIN.id, "/maps/m1"],
    // On the pages of Maps it leads to the list, and it knows nobody else's map.
    ["/maps/m1", ADMIN.id, "/maps"],
    ["/maps", ADMIN.id, "/maps"],
    ["/layers/new", "someone-else", "/maps"],
  ])("from %s, with the last map of %s, Maps leads to %s (D-267)", async (path, userId, href) => {
    stubFetch({ "GET /api/me": { status: 200, body: { user: ADMIN } } });
    act(() => useLastMap.setState({ last: { userId, mapId: "m1" } }));
    renderAt(path, app, { toaster: false });
    const nav = await screen.findByRole("navigation", { name: "Main" });
    expect(within(nav).getByRole("link", { name: "Maps" })).toHaveAttribute("href", href);
  });

  it("forgets the last map at sign-out (D-267)", async () => {
    stubFetch({
      "GET /api/me": { status: 200, body: { user: ADMIN } },
      "POST /api/auth/sign-out": { status: 200, body: { success: true } },
    });
    act(() => useLastMap.setState({ last: { userId: ADMIN.id, mapId: "m1" } }));
    renderAt("/layers", app, { toaster: false });
    await userEvent.click(await screen.findByRole("button", { name: "Sign out" }));
    expect(await screen.findByText("Login screen")).toBeInTheDocument();
    expect(useLastMap.getState().last).toBeNull();
  });

  it("marks Files active on both its tabs", async () => {
    stubFetch({ "GET /api/me": { status: 200, body: { user: ADMIN } } });
    renderAt("/files/uploads/u1", app, { toaster: false });
    const nav = await screen.findByRole("navigation", { name: "Main" });
    const files = within(nav).getByRole("link", { name: "Files" });
    expect(files).toHaveAttribute("href", "/files");
    expect(files).toHaveAttribute("aria-current", "page");
  });

  it("leads to the dashboard through the logo, current at / (D-146)", async () => {
    stubFetch({ "GET /api/me": { status: 200, body: { user: ADMIN } } });
    renderAt("/", app, { toaster: false });
    let nav = await screen.findByRole("navigation", { name: "Main" });
    expect(within(nav).queryByRole("link", { name: "Dashboard" })).toBeNull();
    const home = screen.getAllByRole("link", { name: "Dashboard" });
    expect(home.length).toBeGreaterThan(0);
    for (const link of home) {
      expect(link).toHaveAttribute("href", "/");
      expect(link).toHaveAttribute("aria-current", "page");
    }
    cleanup();
    renderAt("/maps", app, { toaster: false });
    nav = await screen.findByRole("navigation", { name: "Main" });
    expect(within(nav).getByRole("link", { name: "Maps" })).toHaveAttribute("aria-current", "page");
    for (const link of screen.getAllByRole("link", { name: "Dashboard" })) {
      expect(link).not.toHaveAttribute("aria-current");
    }
  });

  it("puts Basemaps under Assets, for admins only", async () => {
    stubFetch({ "GET /api/me": { status: 200, body: { user: ADMIN } } });
    renderAt("/assets/basemaps", app, { toaster: false });
    const nav = await screen.findByRole("navigation", { name: "Main" });
    const assets = within(nav).getByRole("list", { name: "Assets" });
    expect(within(assets).getByRole("link", { name: "Basemaps" })).toHaveAttribute(
      "aria-current",
      "page",
    );
  });

  it("shows other users Maps, Layers, Files, API keys, Account and API reference only (D-085)", async () => {
    stubFetch({ "GET /api/me": { status: 200, body: { user: EDITOR } } });
    renderAt("/", app, { toaster: false });
    const nav = await screen.findByRole("navigation", { name: "Main" });
    expect(
      within(nav)
        .getAllByRole("link")
        .map((link) => link.textContent),
    ).toEqual(["Maps", "Layers", "Files", "API keys", "Account", "API reference"]);
    expect(within(nav).getByRole("list", { name: "Access" })).toBeInTheDocument();
  });

  it("gives publishers Jobs as well, and none of what stays with admins (D-169)", async () => {
    stubFetch({ "GET /api/me": { status: 200, body: { user: PUBLISHER } } });
    renderAt("/", app, { toaster: false });
    const nav = await screen.findByRole("navigation", { name: "Main" });
    expect(
      within(nav)
        .getAllByRole("link")
        .map((link) => link.textContent),
    ).toEqual(["Maps", "Layers", "Files", "Jobs", "API keys", "Account", "API reference"]);
  });

  it("gives admins People, active on Users and on Teams", async () => {
    stubFetch({ "GET /api/me": { status: 200, body: { user: ADMIN } } });
    renderAt("/access/users", app, { toaster: false });
    const nav = await screen.findByRole("navigation", { name: "Main" });
    const access = within(nav).getByRole("list", { name: "Access" });
    expect(
      within(access)
        .getAllByRole("link")
        .map((link) => link.textContent),
    ).toEqual(["People", "Audit log", "API keys"]);
    expect(within(access).getByRole("link", { name: "People" })).toHaveAttribute(
      "aria-current",
      "page",
    );
    expect(within(nav).getByRole("link", { name: "Account" })).toHaveAttribute("href", "/account");
  });

  it("ends with the API reference, opening /docs/api in the same tab (D-108)", async () => {
    stubFetch({ "GET /api/me": { status: 200, body: { user: ADMIN } } });
    renderAt("/", app, { toaster: false });
    const nav = await screen.findByRole("navigation", { name: "Main" });
    const links = within(nav).getAllByRole("link");
    const last = links[links.length - 1];
    expect(last).toHaveTextContent("API reference");
    expect(last).toHaveAttribute("href", "/docs/api");
    expect(last).not.toHaveAttribute("target");
  });

  it("has an Access section with API keys for admins", async () => {
    stubFetch({ "GET /api/me": { status: 200, body: { user: ADMIN } } });
    renderAt("/access/api-keys", app, { toaster: false });
    const nav = await screen.findByRole("navigation", { name: "Main" });
    const access = within(nav).getByRole("list", { name: "Access" });
    expect(within(access).getByRole("link", { name: "API keys" })).toHaveAttribute(
      "aria-current",
      "page",
    );
  });

  it("shows the map editor edge to edge, with Maps active", async () => {
    stubFetch({ "GET /api/me": { status: 200, body: { user: ADMIN } } });
    renderAt("/maps/m1", app, { toaster: false });
    const nav = await screen.findByRole("navigation", { name: "Main" });
    expect(within(nav).getByRole("link", { name: "Maps" })).toHaveAttribute("aria-current", "page");
    expect(screen.getByText("Content").parentElement?.tagName).toBe("MAIN");
  });

  it("signs out and lands on /login", async () => {
    let signedIn = true;
    const { fetchMock } = stubFetch({
      "GET /api/me": () =>
        signedIn ? { status: 200, body: { user: ADMIN } } : { status: 401, body: {} },
      "POST /api/auth/sign-out": () => {
        signedIn = false;
        return { status: 200, body: { success: true } };
      },
    });
    const { current } = renderAt("/layers", app, { toaster: false });
    await userEvent.click(await screen.findByRole("button", { name: "Sign out" }));
    expect(await screen.findByText("Login screen")).toBeInTheDocument();
    expect(current()).toBe("/login");
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/auth/sign-out",
      expect.objectContaining({ method: "POST", body: "{}" }),
    );
  });

  it("asks before signing out of a page with unsaved changes", async () => {
    const { calls } = stubFetch({
      "GET /api/me": { status: 200, body: { user: ADMIN } },
      "POST /api/auth/sign-out": { body: { success: true } },
    });
    renderAt(
      "/layers",
      <>
        {app}
        <Unsaved />
      </>,
      { toaster: false },
    );
    const signedOut = () => calls.some((call) => call.path === "/api/auth/sign-out");
    await userEvent.click(await screen.findByRole("button", { name: "Sign out" }));
    const dialog = await screen.findByRole("alertdialog", { name: "Leave without saving?" });
    expect(signedOut()).toBe(false);
    await userEvent.click(within(dialog).getByRole("button", { name: "Leave" }));
    await waitFor(() => expect(signedOut()).toBe(true));
  });

  it("puts Webhooks, Tools and Account under Settings, after Catalogue, for admins", async () => {
    stubFetch({ "GET /api/me": { status: 200, body: { user: ADMIN } } });
    renderAt("/account", app, { toaster: false });
    const nav = await screen.findByRole("navigation", { name: "Main" });
    const settings = within(nav).getByRole("list", { name: "Settings" });
    expect(
      within(settings)
        .getAllByRole("link")
        .map((link) => link.textContent),
    ).toEqual(["Catalogue", "Webhooks", "Tools", "Account"]);
  });

  it("gives other users a Settings section with Account only", async () => {
    stubFetch({ "GET /api/me": { status: 200, body: { user: EDITOR } } });
    renderAt("/", app, { toaster: false });
    const nav = await screen.findByRole("navigation", { name: "Main" });
    const settings = within(nav).getByRole("list", { name: "Settings" });
    expect(
      within(settings)
        .getAllByRole("link")
        .map((link) => link.textContent),
    ).toEqual(["Account"]);
  });

  it("puts Sign out after the API reference", async () => {
    stubFetch({ "GET /api/me": { status: 200, body: { user: ADMIN } } });
    renderAt("/", app, { toaster: false });
    const nav = await screen.findByRole("navigation", { name: "Main" });
    const apiReference = within(nav).getByRole("link", { name: "API reference" });
    const signOut = screen.getByRole("button", { name: "Sign out" });
    expect(
      apiReference.compareDocumentPosition(signOut) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  });

  it("collapses to icons and expands again, and remembers it", async () => {
    stubFetch({ "GET /api/me": { status: 200, body: { user: ADMIN } } });
    renderAt("/layers", app, { toaster: false });
    await userEvent.click(await screen.findByRole("button", { name: "Collapse sidebar" }));
    const nav = screen.getByRole("navigation", { name: "Main" });
    // The label stays the link's accessible name while only the icon shows.
    expect(within(nav).getByText("Layers")).toHaveClass("sr-only");
    expect(within(nav).getByRole("link", { name: "Layers" })).toHaveAttribute(
      "aria-current",
      "page",
    );
    expect(JSON.parse(localStorage.getItem("karta.sidebar") ?? "{}").state.collapsed).toBe(true);
    await userEvent.click(screen.getByRole("button", { name: "Expand sidebar" }));
    expect(within(nav).getByText("Layers")).not.toHaveClass("sr-only");
  });

  it("toggles with Ctrl+B or Cmd+B, but not while typing", async () => {
    stubFetch({ "GET /api/me": { status: 200, body: { user: ADMIN } } });
    renderAt("/layers", app, { toaster: false });
    await screen.findByRole("button", { name: "Collapse sidebar" });
    fireEvent.keyDown(window, { key: "b", ctrlKey: true });
    expect(screen.getByRole("button", { name: "Expand sidebar" })).toBeInTheDocument();
    fireEvent.keyDown(window, { key: "b", metaKey: true });
    expect(screen.getByRole("button", { name: "Collapse sidebar" })).toBeInTheDocument();
    const input = document.createElement("input");
    document.body.append(input);
    fireEvent.keyDown(input, { key: "b", ctrlKey: true });
    expect(screen.getByRole("button", { name: "Collapse sidebar" })).toBeInTheDocument();
    input.remove();
  });

  it("starts collapsed in the map editor, with its own setting", async () => {
    stubFetch({ "GET /api/me": { status: 200, body: { user: ADMIN } } });
    renderAt("/maps/m1", app, { toaster: false });
    await userEvent.click(await screen.findByRole("button", { name: "Expand sidebar" }));
    expect(useSidebar.getState()).toMatchObject({ editorCollapsed: false, collapsed: false });
  });

  it("opens the menu as a drawer from the top bar, and closes it after following a link", async () => {
    stubFetch({ "GET /api/me": { status: 200, body: { user: ADMIN } } });
    const { current } = renderAt("/", app, { toaster: false });
    await userEvent.click(await screen.findByRole("button", { name: "Open menu" }));
    const drawer = await screen.findByRole("dialog", { name: "Menu" });
    await userEvent.click(within(drawer).getByRole("link", { name: "Layers" }));
    expect(current()).toBe("/layers");
    await vi.waitFor(() => expect(screen.queryByRole("dialog", { name: "Menu" })).toBeNull());
  });

  it("has the theme spinner in the corner and the narrow top bar, but not in the map editor (D-198)", async () => {
    stubFetch({ "GET /api/me": { status: 200, body: { user: ADMIN } } });
    const { unmount } = renderAt("/layers", app, { toaster: false });
    expect(await screen.findAllByRole("button", { name: /^Theme:/ })).toHaveLength(2);
    unmount();
    renderAt("/maps/m1", app, { toaster: false });
    await screen.findByRole("navigation", { name: "Main" });
    expect(screen.queryByRole("button", { name: /^Theme:/ })).toBeNull();
  });
});
