import { screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Route, Switch } from "wouter";
import { ADMIN, renderAt, type StubReply, stubFetch } from "../test/utils.tsx";
import { LoginPage, RESET_REQUESTED } from "./LoginPage.tsx";
import { safeNextPath } from "./session.ts";

afterEach(() => vi.unstubAllGlobals());

const app = (
  <Switch>
    <Route path="/login" component={LoginPage} />
    <Route>{(params) => <p>Landed {JSON.stringify(params)}</p>}</Route>
  </Switch>
);

/** /api/me is 401 until sign-in answers 200. */
function mockSignIn(signInReply: StubReply) {
  let signedIn = false;
  return stubFetch({
    "GET /api/me": () =>
      signedIn ? { status: 200, body: { user: ADMIN } } : { status: 401, body: {} },
    "POST /api/auth/sign-in/email": () => {
      if (signInReply !== "network" && signInReply.status === 200) signedIn = true;
      return signInReply;
    },
  });
}

async function signIn() {
  await userEvent.type(await screen.findByLabelText("Email"), "ada@example.org");
  await userEvent.type(screen.getByLabelText("Password"), "secret");
  await userEvent.click(screen.getByRole("button", { name: "Sign in" }));
}

describe("LoginPage", () => {
  it("signs in and goes to next", async () => {
    const { fetchMock } = mockSignIn({ status: 200, body: {} });
    const { current } = renderAt("/login?next=%2Flayers%2F7", app);
    await signIn();
    expect(await screen.findByText(/^Landed/)).toBeInTheDocument();
    expect(current()).toBe("/layers/7");
    const call = fetchMock.mock.calls.find(([url]) => String(url) === "/api/auth/sign-in/email");
    expect(JSON.parse(String(call?.[1]?.body))).toEqual({
      email: "ada@example.org",
      password: "secret",
    });
  });

  it.each(["//evil.example", "https://evil.example", "/\\evil.example"])(
    "refuses next=%s and goes to /",
    async (next) => {
      mockSignIn({ status: 200, body: {} });
      const { current } = renderAt(`/login?next=${encodeURIComponent(next)}`, app);
      await signIn();
      expect(await screen.findByText(/^Landed/)).toBeInTheDocument();
      expect(current()).toBe("/");
    },
  );

  it.each<[string, StubReply, RegExp]>([
    [
      "wrong credentials",
      { status: 401, body: { code: "INVALID_EMAIL_OR_PASSWORD", message: "Invalid" } },
      /email or password is incorrect/,
    ],
    [
      "a disabled account (403)",
      { status: 403, body: { code: "FAILED_TO_CREATE_SESSION", message: "No" } },
      /account is disabled/,
    ],
    [
      "a disabled account (401)",
      { status: 401, body: { code: "FAILED_TO_CREATE_SESSION", message: "No" } },
      /account is disabled/,
    ],
    ["rate limiting", { status: 429, body: { message: "Too many" } }, /Too many sign-in attempts/],
    ["a network failure", "network", /cannot be reached/],
  ])("explains %s", async (_name, reply, message) => {
    mockSignIn(reply);
    const { current } = renderAt("/login", app);
    await signIn();
    expect(await screen.findByRole("alert")).toHaveTextContent(message);
    expect(current()).toBe("/login");
    expect(screen.getByRole("button", { name: "Sign in" })).toBeEnabled();
  });

  it("says why someone was signed out by a changed password, and takes them where they were (D-259)", async () => {
    mockSignIn({ status: 200, body: {} });
    const { current } = renderAt("/login?next=%2Flayers&notice=password-changed", app);
    expect(
      await screen.findByText("You were signed out. Sign in again with your new password."),
    ).toBeInTheDocument();
    await signIn();
    expect(await screen.findByText(/^Landed/)).toBeInTheDocument();
    expect(current()).toBe("/layers");
  });

  it("redirects away when already signed in", async () => {
    stubFetch({ "GET /api/me": { status: 200, body: { user: ADMIN } } });
    const { current } = renderAt("/login?next=%2Flayers", app);
    expect(await screen.findByText(/^Landed/)).toBeInTheDocument();
    expect(current()).toBe("/layers");
  });

  it("has no sign-up link", async () => {
    stubFetch({ "GET /api/me": { status: 401, body: {} } });
    renderAt("/login", app);
    expect(await screen.findByText(/Accounts are created by an admin\./)).toBeVisible();
    expect(screen.queryByRole("link")).not.toBeInTheDocument();
  });
});

describe("LoginPage, forgot password (D-120)", () => {
  const health = (email: boolean) => ({ body: { status: "ok", version: "0.1.0", email } });

  it("says which version runs", async () => {
    stubFetch({ "GET /api/me": { status: 401, body: {} }, "GET /api/health": health(false) });
    renderAt("/login", app);
    expect(await screen.findByText("Karta 0.1.0")).toBeVisible();
  });

  it("has no forgot-password link when email is off", async () => {
    stubFetch({ "GET /api/me": { status: 401, body: {} }, "GET /api/health": health(false) });
    renderAt("/login", app);
    expect(await screen.findByText(/Ask an admin for a reset link/)).toBeVisible();
    expect(screen.queryByRole("button", { name: "Forgot password?" })).not.toBeInTheDocument();
  });

  it("asks for a reset link and always gives the same answer", async () => {
    const { calls } = stubFetch({
      "GET /api/me": { status: 401, body: {} },
      "GET /api/health": health(true),
      "POST /api/password-resets": { status: 202, body: { status: "accepted" } },
    });
    renderAt("/login", app);
    await userEvent.type(await screen.findByLabelText("Email"), "ada@example.org");
    await userEvent.click(await screen.findByRole("button", { name: "Forgot password?" }));
    expect(screen.getByRole("heading", { name: "Forgot password" })).toBeVisible();
    expect(screen.queryByText(/Ask an admin for a reset link/)).not.toBeInTheDocument();
    const field = screen.getByLabelText("Email");
    expect(field).toHaveValue("ada@example.org");
    await userEvent.clear(field);
    await userEvent.type(field, " who@example.org ");
    await userEvent.click(screen.getByRole("button", { name: "Send reset link" }));
    expect(await screen.findByRole("status")).toHaveTextContent(RESET_REQUESTED);
    expect(RESET_REQUESTED).toBe(
      "If an account uses that address, a link to set a new password is on its way. The email says how long it works.",
    );
    const post = calls.find((call) => call.path === "/api/password-resets");
    expect(post?.method).toBe("POST");
    expect(post?.body).toEqual({ email: "who@example.org" });
    await userEvent.click(screen.getByRole("button", { name: "Back to sign in" }));
    expect(screen.getByRole("heading", { name: "Sign in" })).toBeVisible();
  });

  it("shows the rate limit's message", async () => {
    stubFetch({
      "GET /api/me": { status: 401, body: {} },
      "GET /api/health": health(true),
      "POST /api/password-resets": {
        status: 429,
        body: { error: "rate_limited", message: "Too many attempts. Try again in 42 minutes." },
      },
    });
    renderAt("/login", app);
    await userEvent.click(await screen.findByRole("button", { name: "Forgot password?" }));
    await userEvent.type(screen.getByLabelText("Email"), "ada@example.org");
    await userEvent.click(screen.getByRole("button", { name: "Send reset link" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Too many attempts. Try again in 42 minutes.",
    );
    expect(screen.queryByText(RESET_REQUESTED)).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Send reset link" })).toBeEnabled();
  });
});

describe("safeNextPath", () => {
  it("keeps same-origin paths only", () => {
    expect(safeNextPath("/layers?x=1")).toBe("/layers?x=1");
    expect(safeNextPath(null)).toBe("/");
    expect(safeNextPath("layers")).toBe("/");
    expect(safeNextPath("//evil.example/x")).toBe("/");
    expect(safeNextPath("javascript:alert(1)")).toBe("/");
    expect(safeNextPath("/login?next=/x")).toBe("/");
  });
});

describe("LoginPage, single sign-on (D-137)", () => {
  const health = (sso: { type: string; name: string; createsAccounts?: boolean } | null) => ({
    body: { status: "ok", version: "0.1.0", email: false, sso },
  });

  it.each([
    [true, /New here\? Sign in with GitHub to get an account\./],
    [false, /Accounts are created by an admin\./],
  ])("says how to get an account (made by signing in: %s)", async (createsAccounts, text) => {
    stubFetch({
      "GET /api/me": { status: 401, body: {} },
      "GET /api/health": health({ type: "github", name: "GitHub", createsAccounts }),
    });
    renderAt("/login", app);
    expect(await screen.findByText(text)).toBeVisible();
  });

  it("offers no single sign-on when the server has none", async () => {
    stubFetch({ "GET /api/me": { status: 401, body: {} }, "GET /api/health": health(null) });
    renderAt("/login", app);
    expect(await screen.findByText(/Ask an admin for a reset link/)).toBeVisible();
    expect(screen.queryByRole("button", { name: /Sign in with/ })).not.toBeInTheDocument();
  });

  it("starts single sign-on and keeps where the user was heading", async () => {
    const assign = vi.fn();
    vi.stubGlobal("location", { ...window.location, assign });
    const { calls } = stubFetch({
      "GET /api/me": { status: 401, body: {} },
      "GET /api/health": health({ type: "oidc", name: "Keycloak" }),
      "POST /api/auth/sign-in/social": {
        status: 200,
        body: { url: "https://idp.example.org/authorize?x=1", redirect: true },
      },
    });
    renderAt("/login?next=%2Fmaps", app);
    await userEvent.click(await screen.findByRole("button", { name: "Sign in with Keycloak" }));
    const post = calls.find((call) => call.path === "/api/auth/sign-in/social");
    expect(post?.body).toEqual({
      provider: "oidc",
      callbackURL: "/maps",
      errorCallbackURL: "/login?next=%2Fmaps",
    });
    expect(assign).toHaveBeenCalledWith("https://idp.example.org/authorize?x=1");
    // The password form stays.
    expect(screen.getByLabelText("Password")).toBeVisible();
  });

  it("asks for GitHub by its own type", async () => {
    vi.stubGlobal("location", { ...window.location, assign: vi.fn() });
    const { calls } = stubFetch({
      "GET /api/me": { status: 401, body: {} },
      "GET /api/health": health({ type: "github", name: "GitHub" }),
      "POST /api/auth/sign-in/social": { status: 200, body: { url: "https://github.com/x" } },
    });
    renderAt("/login", app);
    await userEvent.click(await screen.findByRole("button", { name: "Sign in with GitHub" }));
    const post = calls.find((call) => call.path === "/api/auth/sign-in/social");
    expect(post?.body).toMatchObject({ provider: "github" });
  });

  it.each([
    ["email_not_verified", /not confirmed there/],
    ["email_not_found", /gave no email address/],
    ["unable_to_get_user_info", /did not answer as expected/],
    ["signup_disabled", /no Karta account yet/],
    ["account_not_linked", /could not be matched to your account/],
    ["unable_to_create_session", /disabled, or your groups give it no role/],
    ["something_else", /Single sign-on failed/],
  ])("explains a refused sign-in (%s)", async (code, message) => {
    stubFetch({
      "GET /api/me": { status: 401, body: {} },
      "GET /api/health": health({ type: "oidc", name: "Keycloak" }),
    });
    renderAt(`/login?error=${code}`, app);
    expect(await screen.findByRole("alert")).toHaveTextContent(message);
  });
});

describe("LoginPage frame (D-148)", () => {
  const healthWith = (catalogue: { title: string | null } | null) => ({
    status: 200,
    body: { status: "ok", version: "0.0.0", email: false, sso: null, catalogue },
  });

  it("links to the public catalogue when it is on, with its title", async () => {
    stubFetch({
      "GET /api/me": { status: 401, body: {} },
      "GET /api/health": healthWith({ title: "City open data" }),
    });
    renderAt("/login", app);
    const link = await screen.findByRole("link", { name: /Browse the public catalogue/ });
    expect(link).toHaveAttribute("href", "/explore");
    expect(screen.getByText("City open data")).toBeInTheDocument();
  });

  it("shows no title line without one, and no link when off", async () => {
    stubFetch({
      "GET /api/me": { status: 401, body: {} },
      "GET /api/health": healthWith({ title: null }),
    });
    const { unmount } = renderAt("/login", app);
    expect(
      await screen.findByRole("link", { name: /Browse the public catalogue/ }),
    ).toBeInTheDocument();
    unmount();
    stubFetch({ "GET /api/me": { status: 401, body: {} }, "GET /api/health": healthWith(null) });
    renderAt("/login", app);
    await screen.findByLabelText("Email");
    expect(screen.queryByRole("link", { name: /Browse/ })).toBeNull();
  });

  it("titles the page and draws the painting", async () => {
    stubFetch({ "GET /api/me": { status: 401, body: {} } });
    renderAt("/login", app);
    await screen.findByLabelText("Email");
    expect(document.title).toBe("Sign in · Karta");
    expect(screen.getByTestId("auth-art")).toHaveAttribute("aria-hidden", "true");
  });
});
