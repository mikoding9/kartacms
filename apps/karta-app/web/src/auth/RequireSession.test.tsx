import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Route, Switch } from "wouter";
import { api } from "../api/client.ts";
import { ADMIN, renderAt, stubFetch } from "../test/utils.tsx";
import { RequireSession, useCurrentUser } from "./RequireSession.tsx";

afterEach(() => vi.unstubAllGlobals());

function Who() {
  const user = useCurrentUser();
  return <p>Hello {user.name}</p>;
}

function LayersScreen() {
  return (
    <button type="button" onClick={() => api("/api/layers").catch(() => undefined)}>
      Load layers
    </button>
  );
}

const app = (
  <Switch>
    <Route path="/login">
      <p>Login screen</p>
    </Route>
    <Route>
      <RequireSession>
        <Switch>
          <Route path="/layers" component={LayersScreen} />
          <Route component={Who} />
        </Switch>
      </RequireSession>
    </Route>
  </Switch>
);

describe("RequireSession", () => {
  it("redirects to /login?next=… when /api/me answers 401", async () => {
    stubFetch({ "GET /api/me": { status: 401, body: { message: "Unauthorized" } } });
    const { current } = renderAt("/layers/42?tab=style", app);
    expect(await screen.findByText("Login screen")).toBeInTheDocument();
    expect(current()).toBe(`/login?next=${encodeURIComponent("/layers/42?tab=style")}`);
  });

  it("shows a spinner while loading, then the children with the current user", async () => {
    stubFetch({ "GET /api/me": { status: 200, body: { user: ADMIN } } });
    renderAt("/", app);
    expect(screen.getByRole("status", { name: "Loading" })).toBeInTheDocument();
    expect(await screen.findByText("Hello Ada Admin")).toBeInTheDocument();
  });

  it("sends you to login when a later API call answers 401", async () => {
    let signedIn = true;
    stubFetch({
      "GET /api/me": () =>
        signedIn ? { status: 200, body: { user: ADMIN } } : { status: 401, body: {} },
      "GET /api/layers": { status: 401, body: { error: "unauthorized", message: "Sign in" } },
    });
    const { current } = renderAt("/layers", app);
    await userEvent.click(await screen.findByRole("button", { name: "Load layers" }));
    signedIn = false;
    expect(await screen.findByText("Login screen")).toBeInTheDocument();
    await waitFor(() => expect(current()).toBe("/login?next=%2Flayers"));
  });
});
