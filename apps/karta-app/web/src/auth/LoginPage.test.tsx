import { screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Route, Switch } from "wouter";
import { ADMIN, renderAt, type StubReply, stubFetch } from "../test/utils.tsx";
import { LoginPage } from "./LoginPage.tsx";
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

  it("redirects away when already signed in", async () => {
    stubFetch({ "GET /api/me": { status: 200, body: { user: ADMIN } } });
    const { current } = renderAt("/login?next=%2Flayers", app);
    expect(await screen.findByText(/^Landed/)).toBeInTheDocument();
    expect(current()).toBe("/layers");
  });

  it("has no sign-up link", async () => {
    stubFetch({ "GET /api/me": { status: 401, body: {} } });
    renderAt("/login", app);
    expect(await screen.findByText("Accounts are created by an administrator.")).toBeVisible();
    expect(screen.queryByRole("link")).not.toBeInTheDocument();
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
