import { screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { renderAt, type StubRoutes, stubFetch } from "../test/utils.tsx";
import { EXPIRED_LINK, InvitePage, passwordProblem } from "./InvitePage.tsx";

afterEach(() => vi.unstubAllGlobals());

const PATH = "/api/invitations/tok123";
const INFO = {
  kind: "invite",
  name: "Vera Viewer",
  email: "vera@example.org",
  expiresAt: "2026-12-28T10:00:00Z",
};

function renderInvite(routes: StubRoutes, kind: "invite" | "reset" = "invite") {
  const stub = stubFetch(routes);
  const rendered = renderAt(
    `/${kind === "invite" ? "invite" : "reset-password"}/tok123`,
    <InvitePage token="tok123" kind={kind} />,
  );
  return { ...stub, ...rendered };
}

describe("passwordProblem", () => {
  it("wants 12 to 128 characters, typed twice the same", () => {
    expect(passwordProblem("short", "short")).toEqual({
      password: "Use at least 12 characters.",
    });
    expect(passwordProblem("a".repeat(129), "a".repeat(129))).toEqual({
      password: "Use at most 128 characters.",
    });
    expect(passwordProblem("correct horse", "correct horsf")).toEqual({
      repeat: "The passwords do not match.",
    });
    expect(passwordProblem("correct horse", "correct horse")).toBeNull();
  });
});

describe("InvitePage", () => {
  it("shows who the link is for, then sets the password and goes to sign in", async () => {
    const { calls, current } = renderInvite({
      [`GET ${PATH}`]: { body: INFO },
      [`POST ${PATH}`]: { status: 204 },
    });
    expect(await screen.findByText("Vera Viewer")).toBeInTheDocument();
    expect(screen.getByText("vera@example.org")).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Set your password" })).toBeInTheDocument();

    await userEvent.type(screen.getByLabelText("New password"), "short");
    await userEvent.type(screen.getByLabelText("Repeat the password"), "short");
    await userEvent.click(screen.getByRole("button", { name: "Set password" }));
    expect(screen.getByText("Use at least 12 characters.")).toBeInTheDocument();
    expect(calls.some((call) => call.method === "POST")).toBe(false);

    await userEvent.clear(screen.getByLabelText("New password"));
    await userEvent.type(screen.getByLabelText("New password"), "a long passphrase");
    await userEvent.clear(screen.getByLabelText("Repeat the password"));
    await userEvent.type(screen.getByLabelText("Repeat the password"), "a long passphrase!");
    await userEvent.click(screen.getByRole("button", { name: "Set password" }));
    expect(screen.getByText("The passwords do not match.")).toBeInTheDocument();

    await userEvent.type(screen.getByLabelText("New password"), "!");
    await userEvent.click(screen.getByRole("button", { name: "Set password" }));
    await vi.waitFor(() => expect(current()).toBe("/login?notice=password-set"));
    const post = calls.find((call) => call.method === "POST");
    expect(post?.body).toEqual({ password: "a long passphrase!" });
  });

  it("says so when the link expired or was used", async () => {
    renderInvite({
      [`GET ${PATH}`]: { status: 404, body: { error: "invalid_link", message: "Invalid link." } },
    });
    expect(await screen.findByText(EXPIRED_LINK)).toBeInTheDocument();
    expect(screen.queryByLabelText("New password")).not.toBeInTheDocument();
  });

  it("says so when the link is used up while the form is open", async () => {
    renderInvite({
      [`GET ${PATH}`]: { body: INFO },
      [`POST ${PATH}`]: { status: 404, body: { error: "invalid_link", message: "Invalid link." } },
    });
    await userEvent.type(await screen.findByLabelText("New password"), "a long passphrase");
    await userEvent.type(screen.getByLabelText("Repeat the password"), "a long passphrase");
    await userEvent.click(screen.getByRole("button", { name: "Set password" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(EXPIRED_LINK);
  });

  it("titles a reset link for a new password", async () => {
    renderInvite({ [`GET ${PATH}`]: { body: { ...INFO, kind: "reset" } } }, "reset");
    expect(
      await screen.findByRole("heading", { name: "Choose a new password" }),
    ).toBeInTheDocument();
  });
});
