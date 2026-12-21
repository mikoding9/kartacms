import { screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Route, Switch } from "wouter";
import { RequireSession } from "../auth/RequireSession.tsx";
import { ADMIN, renderAt, stubFetch } from "../test/utils.tsx";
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
