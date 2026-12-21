import { screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Route, Switch } from "wouter";
import { RequireSession } from "../auth/RequireSession.tsx";
import { ADMIN, EDITOR, renderAt, stubFetch } from "../test/utils.tsx";
import { AppShell } from "./AppShell.tsx";

afterEach(() => vi.unstubAllGlobals());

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

describe("AppShell", () => {
  it("marks Layers active on a layer's page and shows the user", async () => {
    stubFetch({ "GET /api/me": { status: 200, body: { user: ADMIN } } });
    renderAt("/layers/42", app);
    const nav = await screen.findByRole("navigation", { name: "Main" });
    expect(within(nav).getByRole("link", { name: "Layers" })).toHaveAttribute(
      "aria-current",
      "page",
    );
    expect(within(nav).getByRole("link", { name: "Maps" })).not.toHaveAttribute("aria-current");
    expect(screen.getByText("Ada Admin")).toBeInTheDocument();
    expect(screen.getByText("Admin")).toBeInTheDocument();
  });

  it("has an Activity section with Jobs and Uploads", async () => {
    stubFetch({ "GET /api/me": { status: 200, body: { user: ADMIN } } });
    renderAt("/activity/jobs/j1", app);
    const nav = await screen.findByRole("navigation", { name: "Main" });
    const activity = within(nav).getByRole("list", { name: "Activity" });
    expect(within(activity).getByRole("link", { name: "Jobs" })).toHaveAttribute(
      "aria-current",
      "page",
    );
    expect(within(activity).getByRole("link", { name: "Uploads" })).toHaveAttribute(
      "href",
      "/activity/uploads",
    );
    expect(within(nav).getByRole("link", { name: "Layers" })).not.toHaveAttribute("aria-current");
  });

  it("marks Maps active at /", async () => {
    stubFetch({ "GET /api/me": { status: 200, body: { user: ADMIN } } });
    renderAt("/", app);
    const nav = await screen.findByRole("navigation", { name: "Main" });
    expect(within(nav).getByRole("link", { name: "Maps" })).toHaveAttribute("aria-current", "page");
  });

  it("has a Settings section with Basemaps for admins only", async () => {
    stubFetch({ "GET /api/me": { status: 200, body: { user: ADMIN } } });
    renderAt("/settings/basemaps", app);
    const nav = await screen.findByRole("navigation", { name: "Main" });
    const settings = within(nav).getByRole("list", { name: "Settings" });
    expect(within(settings).getByRole("link", { name: "Basemaps" })).toHaveAttribute(
      "aria-current",
      "page",
    );
  });

  it("shows other users Maps, Layers, My exports, API keys, Account and API reference only (D-085)", async () => {
    stubFetch({ "GET /api/me": { status: 200, body: { user: EDITOR } } });
    renderAt("/", app);
    const nav = await screen.findByRole("navigation", { name: "Main" });
    expect(
      within(nav)
        .getAllByRole("link")
        .map((link) => link.textContent),
    ).toEqual(["Maps", "Layers", "My exports", "API keys", "Account", "API reference"]);
    expect(within(nav).getByRole("list", { name: "Access" })).toBeInTheDocument();
  });

  it("gives admins Users, Roles and Account", async () => {
    stubFetch({ "GET /api/me": { status: 200, body: { user: ADMIN } } });
    renderAt("/access/users", app);
    const nav = await screen.findByRole("navigation", { name: "Main" });
    const access = within(nav).getByRole("list", { name: "Access" });
    expect(
      within(access)
        .getAllByRole("link")
        .map((link) => link.textContent),
    ).toEqual(["Users", "Roles", "API keys"]);
    expect(within(access).getByRole("link", { name: "Users" })).toHaveAttribute(
      "aria-current",
      "page",
    );
    expect(within(nav).getByRole("link", { name: "Account" })).toHaveAttribute("href", "/account");
  });

  it("ends with the API reference, opening /docs/api in the same tab (D-108)", async () => {
    stubFetch({ "GET /api/me": { status: 200, body: { user: ADMIN } } });
    renderAt("/", app);
    const nav = await screen.findByRole("navigation", { name: "Main" });
    const links = within(nav).getAllByRole("link");
    const last = links[links.length - 1];
    expect(last).toHaveTextContent("API reference");
    expect(last).toHaveAttribute("href", "/docs/api");
    expect(last).not.toHaveAttribute("target");
  });

  it("has an Access section with API keys for admins", async () => {
    stubFetch({ "GET /api/me": { status: 200, body: { user: ADMIN } } });
    renderAt("/access/api-keys", app);
    const nav = await screen.findByRole("navigation", { name: "Main" });
    const access = within(nav).getByRole("list", { name: "Access" });
    expect(within(access).getByRole("link", { name: "API keys" })).toHaveAttribute(
      "aria-current",
      "page",
    );
  });

  it("shows the map editor edge to edge, with Maps active", async () => {
    stubFetch({ "GET /api/me": { status: 200, body: { user: ADMIN } } });
    renderAt("/maps/m1", app);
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
    const { current } = renderAt("/layers", app);
    await userEvent.click(await screen.findByRole("button", { name: "Sign out" }));
    expect(await screen.findByText("Login screen")).toBeInTheDocument();
    expect(current()).toBe("/login");
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/auth/sign-out",
      expect.objectContaining({ method: "POST", body: "{}" }),
    );
  });
});
