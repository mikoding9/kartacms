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

  describe("with a temporary password (D-259)", () => {
    const MARKED = { ...ADMIN, mustChangePassword: true };
    const health = { "GET /api/health": { body: { status: "ok", version: "1.2.3" } } };
    const fill = async (current: string, password: string, repeat = password) => {
      await userEvent.type(screen.getByLabelText("The password you were given"), current);
      await userEvent.type(screen.getByLabelText("New password"), password);
      await userEvent.type(screen.getByLabelText("Repeat the new password"), repeat);
      await userEvent.click(screen.getByRole("button", { name: "Set password" }));
    };

    it("shows only the page to choose one's own, at any address, and asks for nothing else", async () => {
      const { calls } = stubFetch({ ...health, "GET /api/me": { body: { user: MARKED } } });
      const { current } = renderAt("/layers", app);
      expect(
        await screen.findByRole("heading", { level: 1, name: "Choose your own password" }),
      ).toBeInTheDocument();
      expect(screen.getByText(/The password you were given is temporary\./)).toBeInTheDocument();
      expect(screen.getByText("Signed in as ada@example.org.")).toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "Load layers" })).not.toBeInTheDocument();
      expect(current()).toBe("/layers");
      expect(document.title).toMatch(/^Choose your own password/);
      const asked = new Set(calls.map((call) => `${call.method} ${call.path}`));
      expect([...asked].sort()).toEqual(["GET /api/health", "GET /api/me"]);
    });

    it("goes on to the page that was asked for once the password is changed", async () => {
      let marked = true;
      const { calls } = stubFetch({
        ...health,
        "GET /api/me": () => ({ body: { user: { ...ADMIN, mustChangePassword: marked } } }),
        "POST /api/auth/change-password": () => {
          marked = false;
          return { body: { token: "t", user: {} } };
        },
      });
      const { current } = renderAt("/layers", app);
      await screen.findByRole("heading", { name: "Choose your own password" });
      await fill("the temporary one", "only mine to know");
      expect(await screen.findByRole("button", { name: "Load layers" })).toBeInTheDocument();
      expect(current()).toBe("/layers");
      expect(calls.find((call) => call.path === "/api/auth/change-password")?.body).toEqual({
        currentPassword: "the temporary one",
        newPassword: "only mine to know",
      });
    });

    it("says at the field what is wrong: the same password, a wrong one, a short one", async () => {
      let answer: { status: number; body: unknown } = {
        status: 400,
        body: {
          code: "PASSWORD_UNCHANGED",
          message: "This is the password you were given. Choose another, which only you know.",
        },
      };
      const { calls } = stubFetch({
        ...health,
        "GET /api/me": { body: { user: MARKED } },
        "POST /api/auth/change-password": () => answer,
      });
      renderAt("/", app);
      await screen.findByRole("heading", { name: "Choose your own password" });
      await fill("the temporary one", "short", "short");
      expect(await screen.findByText("Use at least 12 characters.")).toBeInTheDocument();
      expect(calls.some((call) => call.method === "POST")).toBe(false);
      await userEvent.clear(screen.getByLabelText("New password"));
      await userEvent.clear(screen.getByLabelText("Repeat the new password"));
      await userEvent.type(screen.getByLabelText("New password"), "the temporary one");
      await userEvent.type(screen.getByLabelText("Repeat the new password"), "the temporary one");
      await userEvent.click(screen.getByRole("button", { name: "Set password" }));
      expect(
        await screen.findByText(
          "This is the password you were given. Choose another, which only you know.",
        ),
      ).toBeInTheDocument();
      expect(screen.getByLabelText("New password")).toBeInvalid();
      answer = { status: 400, body: { code: "INVALID_PASSWORD", message: "Invalid password" } };
      await userEvent.click(screen.getByRole("button", { name: "Set password" }));
      expect(await screen.findByText("The current password is incorrect.")).toBeInTheDocument();
      answer = { status: 500, body: { error: "internal_error", message: "It broke." } };
      await userEvent.click(screen.getByRole("button", { name: "Set password" }));
      expect(await screen.findByRole("alert")).toHaveTextContent("It broke.");
      // Still the same page.
      expect(screen.getByRole("heading", { name: "Choose your own password" })).toBeInTheDocument();
    });

    it("offers to sign out, and says when that fails", async () => {
      let fails = true;
      stubFetch({
        ...health,
        "GET /api/me": { body: { user: MARKED } },
        "POST /api/auth/sign-out": () =>
          fails ? { status: 500, body: { message: "no" } } : { body: { success: true } },
      });
      const { current } = renderAt("/layers", app);
      await userEvent.click(await screen.findByRole("button", { name: "Sign out" }));
      expect(await screen.findByRole("alert")).toHaveTextContent("Signing out failed. Try again.");
      fails = false;
      await userEvent.click(screen.getByRole("button", { name: "Sign out" }));
      expect(await screen.findByText("Login screen")).toBeInTheDocument();
      expect(current()).toBe("/login");
    });
  });
});
