import { screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CurrentUserProvider } from "../auth/RequireSession.tsx";
import { EDITOR, findToast, renderAt, type StubRoutes, stubFetch } from "../test/utils.tsx";
import { AccountPage } from "./AccountPage.tsx";

afterEach(() => vi.unstubAllGlobals());

function renderAccount(routes: StubRoutes = {}) {
  const stub = stubFetch(routes);
  const rendered = renderAt(
    "/account",
    <CurrentUserProvider user={EDITOR}>
      <AccountPage />
    </CurrentUserProvider>,
  );
  return { ...stub, ...rendered };
}

describe("AccountPage", () => {
  it("shows the role and teams read-only and links to the API keys", () => {
    renderAccount();
    const role = within(screen.getByRole("region", { name: "Role and teams" }));
    expect(role.getByText("Editor")).toBeInTheDocument();
    expect(role.getByText(/^Your teams: Field\./)).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Your API keys" })).toHaveAttribute(
      "href",
      "/access/api-keys",
    );
  });

  it("saves the name", async () => {
    const { calls } = renderAccount({
      "PATCH /api/me": { body: { user: { ...EDITOR, name: "Ed Smith" } } },
    });
    const name = within(screen.getByRole("region", { name: "Name" }));
    await userEvent.clear(name.getByLabelText("Name"));
    await userEvent.type(name.getByLabelText("Name"), "Ed Smith ");
    await userEvent.click(name.getByRole("button", { name: "Save" }));
    expect(await findToast("Saved.")).toBeInTheDocument();
    expect(calls.find((call) => call.method === "PATCH")?.body).toEqual({ name: "Ed Smith" });
  });

  it("changes the password through better-auth and signs out other sessions", async () => {
    let attempt = 0;
    const { calls } = renderAccount({
      "POST /api/auth/change-password": () => {
        attempt += 1;
        return attempt === 1
          ? { status: 400, body: { code: "INVALID_PASSWORD", message: "Invalid password" } }
          : { body: { token: null } };
      },
    });
    const section = within(screen.getByRole("region", { name: "Password" }));
    // Said before, not after: a script with a revoked key stops working.
    expect(
      section.getByText(
        "Changing it signs you out everywhere else and revokes your API keys that can write.",
      ),
    ).toBeInTheDocument();
    await userEvent.type(section.getByLabelText("Current password"), "wrong password");
    await userEvent.type(section.getByLabelText("New password"), "a new passphrase");
    await userEvent.type(section.getByLabelText("Repeat the new password"), "a new passphrase");
    await userEvent.click(section.getByRole("button", { name: "Change password" }));
    expect(await section.findByText("The current password is incorrect.")).toBeInTheDocument();
    await userEvent.click(section.getByRole("button", { name: "Change password" }));
    expect(await findToast("Password changed.")).toBeInTheDocument();
    expect(calls.at(-1)?.body).toEqual({
      currentPassword: "wrong password",
      newPassword: "a new passphrase",
    });
  });

  it("offers the theme under Appearance", () => {
    renderAccount();
    const appearance = within(screen.getByRole("region", { name: "Appearance" }));
    expect(appearance.getByRole("radio", { name: "System" })).toBeInTheDocument();
    expect(appearance.getByRole("radio", { name: "Light" })).toBeInTheDocument();
    expect(appearance.getByRole("radio", { name: "Dark" })).toBeInTheDocument();
  });
});
