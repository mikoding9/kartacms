import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Route, Switch } from "wouter";
import { api } from "../api/client.ts";
import { ADMIN, findToast, renderAt, stubFetch } from "../test/utils.tsx";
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
    const health = {
      "GET /api/health": {
        body: { status: "ok", version: "1.2.3", catalogue: { title: "Open maps" } },
      },
    };
    const SAME = "This is the password you were given. Choose another that only you know.";
    const given = () => screen.getByLabelText("The password you were given");
    const fill = async (current: string, password: string, repeat = password) => {
      await userEvent.type(given(), current);
      await userEvent.type(screen.getByLabelText("New password"), password);
      await userEvent.type(screen.getByLabelText("Repeat the new password"), repeat);
      await userEvent.click(screen.getByRole("button", { name: "Set password" }));
    };
    const again = async (label: string, value: string) => {
      await userEvent.clear(screen.getByLabelText(label));
      await userEvent.type(screen.getByLabelText(label), value);
    };

    it("shows only the page to choose one's own, at any address, and asks for nothing else", async () => {
      const { calls } = stubFetch({ ...health, "GET /api/me": { body: { user: MARKED } } });
      const { current } = renderAt("/layers", app);
      expect(
        await screen.findByRole("heading", { level: 1, name: "Choose your own password" }),
      ).toBeInTheDocument();
      expect(
        screen.getByText(
          "The password you were given is temporary. Choose one that only you know. Then Karta opens.",
        ),
      ).toBeInTheDocument();
      // Said before the button, not after.
      expect(
        screen.getByText("You stay signed in here; other devices are signed out."),
      ).toBeInTheDocument();
      expect(screen.getByText("Signed in as ada@example.org.")).toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "Load layers" })).not.toBeInTheDocument();
      expect(current()).toBe("/layers");
      expect(document.title).toMatch(/^Choose your own password/);
      // The first field is where the person starts.
      expect(given()).toHaveFocus();
      const asked = new Set(calls.map((call) => `${call.method} ${call.path}`));
      expect([...asked].sort()).toEqual(["GET /api/health", "GET /api/me"]);
      // They can go nowhere else yet, the public catalogue included.
      await waitFor(() => expect(calls.some((call) => call.path === "/api/health")).toBe(true));
      expect(screen.queryByRole("link", { name: /public catalogue/ })).not.toBeInTheDocument();
    });

    it("goes on to the page that was asked for once the password is changed, and says so there", async () => {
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
      expect(await findToast("Password changed.")).toBeInTheDocument();
      expect(calls.find((call) => call.path === "/api/auth/change-password")?.body).toEqual({
        currentPassword: "the temporary one",
        newPassword: "only mine to know",
      });
    });

    it("says nothing of a changed password to someone who had none to change", async () => {
      stubFetch({ "GET /api/me": { body: { user: ADMIN } } });
      renderAt("/", app);
      expect(await screen.findByText("Hello Ada Admin")).toBeInTheDocument();
      expect(screen.queryByText("Password changed.")).not.toBeInTheDocument();
    });

    it("says at the field what is wrong, aloud, and puts the focus there", async () => {
      let answer: { status: number; body: unknown } = {
        status: 400,
        body: { code: "PASSWORD_UNCHANGED", message: SAME },
      };
      const { calls } = stubFetch({
        ...health,
        "GET /api/me": { body: { user: MARKED } },
        "POST /api/auth/change-password": () => answer,
      });
      renderAt("/", app);
      await screen.findByRole("heading", { name: "Choose your own password" });
      const fresh = () => screen.getByLabelText("New password");
      expect(fresh()).toHaveAccessibleDescription("At least 12 characters.");

      // Found in the browser: too short. The hint gives way to the error.
      await fill("the temporary one", "short", "short");
      await waitFor(() =>
        expect(fresh()).toHaveAccessibleDescription("Use at least 12 characters."),
      );
      expect(screen.getByRole("alert")).toHaveTextContent("Use at least 12 characters.");
      expect(fresh()).toHaveFocus();
      expect(calls.some((call) => call.method === "POST")).toBe(false);

      // Found in the browser: the two differ.
      await again("New password", "only mine to know");
      await again("Repeat the new password", "only mine to knov");
      await userEvent.click(screen.getByRole("button", { name: "Set password" }));
      const repeat = screen.getByLabelText("Repeat the new password");
      await waitFor(() =>
        expect(repeat).toHaveAccessibleDescription("The passwords do not match."),
      );
      expect(repeat).toHaveFocus();
      expect(fresh()).toHaveAccessibleDescription("At least 12 characters.");

      // The server: the same as the temporary one. The error sits on the new password.
      await again("New password", "the temporary one");
      await again("Repeat the new password", "the temporary one");
      await userEvent.click(screen.getByRole("button", { name: "Set password" }));
      await waitFor(() => expect(fresh()).toHaveAccessibleDescription(SAME));
      expect(fresh()).toBeInvalid();
      expect(fresh()).toHaveFocus();
      expect(screen.getByRole("alert")).toHaveTextContent(SAME);

      // The server: not the password they were given, in the words of the label.
      answer = { status: 400, body: { code: "INVALID_PASSWORD", message: "Invalid password" } };
      await userEvent.click(screen.getByRole("button", { name: "Set password" }));
      await waitFor(() =>
        expect(given()).toHaveAccessibleDescription("That is not the password you were given."),
      );
      expect(given()).toHaveFocus();
      expect(screen.getByRole("alert")).toHaveTextContent(
        "That is not the password you were given.",
      );

      // Nobody's field: said above the form.
      answer = { status: 500, body: { error: "internal_error", message: "It broke." } };
      await userEvent.click(screen.getByRole("button", { name: "Set password" }));
      expect(await screen.findByText("It broke.")).toBeInTheDocument();
      expect(screen.getByRole("heading", { name: "Choose your own password" })).toBeInTheDocument();
    });

    it("keeps the button for a form that is filled in, as the other forms do", async () => {
      stubFetch({ ...health, "GET /api/me": { body: { user: MARKED } } });
      renderAt("/", app);
      const button = await screen.findByRole("button", { name: "Set password" });
      expect(button).toBeDisabled();
      await userEvent.type(given(), "the temporary one");
      await userEvent.type(screen.getByLabelText("New password"), "only mine to know");
      expect(button).toBeDisabled();
      await userEvent.type(screen.getByLabelText("Repeat the new password"), "o");
      expect(button).toBeEnabled();
    });

    it("sends a session that ended elsewhere to sign in, with the reason", async () => {
      stubFetch({
        ...health,
        "GET /api/me": { body: { user: MARKED } },
        "POST /api/auth/change-password": {
          status: 401,
          body: { code: "UNAUTHORIZED", message: "Unauthorized" },
        },
      });
      const { current } = renderAt("/layers", app);
      await screen.findByRole("heading", { name: "Choose your own password" });
      await fill("the temporary one", "only mine to know");
      expect(await screen.findByText("Login screen")).toBeInTheDocument();
      expect(current()).toBe("/login?next=%2Flayers&notice=password-changed");
      expect(screen.queryByText("Unauthorized")).not.toBeInTheDocument();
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
