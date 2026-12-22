import { screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { RoleJson, UserJson } from "../api/types.ts";
import { CurrentUserProvider } from "../auth/RequireSession.tsx";
import { ADMIN, renderAt, type StubRoutes, stubFetch } from "../test/utils.tsx";
import { chooseOption } from "../ui/testing.ts";
import { deliveryFailedMessage, EMAIL_OFF_NOTE, EMAIL_ON_NOTE, UsersPage } from "./UsersPage.tsx";

afterEach(() => vi.unstubAllGlobals());

const ROLES: RoleJson[] = [
  { id: "r-admin", name: "Admin", isAdmin: true, userCount: 1, permissionCount: 0, createdAt: "" },
  {
    id: "r-viewer",
    name: "Viewer",
    isAdmin: false,
    userCount: 1,
    permissionCount: 2,
    createdAt: "",
  },
];

function makeUser(overrides: Partial<UserJson> = {}): UserJson {
  return {
    id: "u1",
    name: "Ada Admin",
    email: "ada@example.org",
    roleId: "r-admin",
    roleName: "Admin",
    isAdmin: true,
    status: "active",
    hasPassword: true,
    invitePending: false,
    createdAt: "2026-12-01T10:00:00Z",
    ...overrides,
  };
}

const ADA = makeUser();
const VERA = makeUser({
  id: "u3",
  name: "Vera Viewer",
  email: "vera@example.org",
  roleId: "r-viewer",
  roleName: "Viewer",
  isAdmin: false,
  hasPassword: false,
  invitePending: true,
});

function renderUsers(routes: StubRoutes = {}) {
  const stub = stubFetch({
    "GET /api/users": { body: { users: [ADA, VERA] } },
    "GET /api/roles": { body: { roles: ROLES } },
    ...routes,
  });
  const rendered = renderAt(
    "/access/users",
    <CurrentUserProvider user={ADMIN}>
      <UsersPage />
    </CurrentUserProvider>,
  );
  return { ...stub, ...rendered };
}

describe("UsersPage", () => {
  it("is the Users tab of People (D-141)", async () => {
    renderUsers();
    expect(await screen.findByRole("heading", { name: "People", level: 1 })).toBeInTheDocument();
    const tabs = screen.getByRole("navigation", { name: "People sections" });
    expect(within(tabs).getByRole("link", { name: "Users" })).toHaveAttribute(
      "aria-current",
      "page",
    );
    expect(within(tabs).getByRole("link", { name: "Roles" })).toHaveAttribute(
      "href",
      "/access/roles",
    );
  });

  it("lists users with their role and status, and says when role changes reach tiles", async () => {
    renderUsers();
    const vera = await screen.findByRole("row", { name: "Vera Viewer" });
    expect(within(vera).getByText("vera@example.org")).toBeInTheDocument();
    expect(within(vera).getByText("Viewer")).toBeInTheDocument();
    expect(within(vera).getByText("Invite pending")).toBeInTheDocument();
    const ada = screen.getByRole("row", { name: "Ada Admin" });
    expect(within(ada).getByText("You")).toBeInTheDocument();
    expect(within(ada).getByText("Active")).toBeInTheDocument();
    expect(screen.getByText(/reach map tiles within about 5 minutes/)).toBeInTheDocument();
  });

  it("marks a user with no password and no pending invite", async () => {
    renderUsers({
      "GET /api/users": { body: { users: [{ ...VERA, invitePending: false }] } },
    });
    const vera = await screen.findByRole("row", { name: "Vera Viewer" });
    expect(within(vera).getByText("No password yet")).toBeInTheDocument();
  });

  it("adds a user and shows the invite link to copy", async () => {
    const created = makeUser({
      id: "u4",
      name: "Nia New",
      email: "nia@example.org",
      roleId: "r-viewer",
      roleName: "Viewer",
      isAdmin: false,
      hasPassword: false,
      invitePending: true,
    });
    const { calls } = renderUsers({
      "POST /api/users": {
        status: 201,
        body: {
          user: created,
          link: {
            kind: "invite",
            url: "http://localhost:5173/invite/abc",
            expiresAt: "2026-12-28T10:00:00Z",
          },
        },
      },
    });
    await userEvent.click(await screen.findByRole("button", { name: "Add user" }));
    const dialog = await screen.findByRole("dialog", { name: "Add user" });
    await userEvent.type(within(dialog).getByLabelText("Name"), "Nia New");
    await userEvent.type(within(dialog).getByLabelText("Email"), " Nia@Example.org ");
    expect(within(dialog).getByRole("combobox", { name: "Role" })).toHaveTextContent("Viewer");
    await userEvent.click(within(dialog).getByRole("button", { name: "Add user" }));

    const linkDialog = await screen.findByRole("dialog", { name: "Invite link for Nia New" });
    expect(within(linkDialog).getByLabelText("Invite link")).toHaveValue(
      "http://localhost:5173/invite/abc",
    );
    expect(linkDialog).toHaveTextContent(
      "Karta doesn't send email: copy the link and send it to them.",
    );
    expect(linkDialog).toHaveTextContent(/Works once, until/);
    const post = calls.find((call) => call.method === "POST" && call.path === "/api/users");
    expect(post?.body).toEqual({ name: "Nia New", email: "nia@example.org", roleId: "r-viewer" });
  });

  it("puts a taken email on the field", async () => {
    renderUsers({
      "POST /api/users": { status: 409, body: { error: "email_taken", message: "Taken." } },
    });
    await userEvent.click(await screen.findByRole("button", { name: "Add user" }));
    const dialog = await screen.findByRole("dialog", { name: "Add user" });
    await userEvent.type(within(dialog).getByLabelText("Name"), "Ada Again");
    await userEvent.type(within(dialog).getByLabelText("Email"), "ada@example.org");
    await userEvent.click(within(dialog).getByRole("button", { name: "Add user" }));
    expect(await within(dialog).findByText("Another user has this email.")).toBeInTheDocument();
  });

  it("shows the last-admin refusal plainly", async () => {
    renderUsers({
      "PATCH /api/users/u3": { status: 409, body: { error: "last_admin", message: "Last admin." } },
    });
    await userEvent.click(await screen.findByRole("button", { name: "Disable Vera Viewer" }));
    const dialog = await screen.findByRole("alertdialog", { name: "Disable Vera Viewer?" });
    expect(dialog).toHaveTextContent(/signed out at once/);
    await userEvent.click(within(dialog).getByRole("button", { name: "Disable" }));
    expect(await within(dialog).findByRole("alert")).toHaveTextContent(
      "This would leave no active admin. Make another user an admin first.",
    );
  });

  it("shows the refusal to change your own role plainly", async () => {
    const { calls } = renderUsers({
      "PATCH /api/users/u1": {
        status: 409,
        body: { error: "cannot_change_self", message: "Not yourself." },
      },
    });
    await userEvent.click(await screen.findByRole("button", { name: "Change role of Ada Admin" }));
    const dialog = await screen.findByRole("dialog", { name: "Change the role of Ada Admin" });
    await chooseOption(within(dialog).getByRole("combobox", { name: "Role" }), "Viewer");
    await userEvent.click(within(dialog).getByRole("button", { name: "Change role" }));
    expect(await within(dialog).findByRole("alert")).toHaveTextContent(
      "You cannot disable, delete or change the role of your own account.",
    );
    expect(calls.find((call) => call.method === "PATCH")?.body).toEqual({ roleId: "r-viewer" });
  });

  it("offers Disable instead when deleting", async () => {
    const { calls } = renderUsers({
      "PATCH /api/users/u3": { body: { user: { ...VERA, status: "disabled" } } },
    });
    await userEvent.click(await screen.findByRole("button", { name: "Delete Vera Viewer" }));
    const dialog = await screen.findByRole("dialog", { name: "Delete Vera Viewer?" });
    expect(dialog).toHaveTextContent(/Their maps stay, without an owner/);
    await userEvent.click(within(dialog).getByRole("button", { name: "Disable instead" }));
    expect(await screen.findByText("Vera Viewer was disabled.")).toBeInTheDocument();
    expect(calls.find((call) => call.method === "PATCH")?.body).toEqual({ status: "disabled" });
    expect(calls.some((call) => call.method === "DELETE")).toBe(false);
  });

  it("makes a new reset link for a user with a password", async () => {
    renderUsers({
      "POST /api/users/u1/link": {
        body: {
          link: {
            kind: "reset",
            url: "http://localhost:5173/reset-password/xyz",
            expiresAt: "2026-12-22T10:00:00Z",
          },
        },
      },
    });
    await userEvent.click(
      await screen.findByRole("button", { name: "New reset link for Ada Admin" }),
    );
    const dialog = await screen.findByRole("dialog", { name: "Password reset link for Ada Admin" });
    expect(within(dialog).getByLabelText("Reset link")).toHaveValue(
      "http://localhost:5173/reset-password/xyz",
    );
  });

  describe("email (D-120)", () => {
    const health = (email: boolean) => ({ body: { status: "ok", version: "0.1.0", email } });
    const RESET = {
      kind: "reset",
      url: "http://localhost:5173/reset-password/xyz",
      expiresAt: "2026-12-22T10:00:00Z",
    };

    it("says links are emailed when email is on", async () => {
      renderUsers({ "GET /api/health": health(true) });
      expect(await screen.findByText(EMAIL_ON_NOTE)).toBeVisible();
      expect(EMAIL_ON_NOTE).toBe("Invite and reset links are emailed.");
      expect(screen.queryByText(EMAIL_OFF_NOTE)).not.toBeInTheDocument();
    });

    it("says to send links yourself when email is off", async () => {
      renderUsers({ "GET /api/health": health(false) });
      expect(await screen.findByText(EMAIL_OFF_NOTE)).toBeVisible();
      expect(EMAIL_OFF_NOTE).toBe("Email is off: copy each link and send it yourself.");
    });

    it("says where a new invite was emailed, and still shows the link", async () => {
      renderUsers({
        "GET /api/health": health(true),
        "POST /api/users": {
          status: 201,
          body: {
            user: makeUser({ id: "u4", name: "Nia New", email: "nia@example.org" }),
            link: { ...RESET, kind: "invite", url: "http://localhost:5173/invite/abc" },
            delivery: { status: "sent", to: "nia@example.org" },
          },
        },
      });
      await screen.findByText(EMAIL_ON_NOTE);
      await userEvent.click(screen.getByRole("button", { name: "Add user" }));
      const dialog = await screen.findByRole("dialog", { name: "Add user" });
      expect(dialog).toHaveTextContent(/emails them an invite link/);
      await userEvent.type(within(dialog).getByLabelText("Name"), "Nia New");
      await userEvent.type(within(dialog).getByLabelText("Email"), "nia@example.org");
      await userEvent.click(within(dialog).getByRole("button", { name: "Add user" }));
      const linkDialog = await screen.findByRole("dialog", { name: "Invite link for Nia New" });
      expect(linkDialog).toHaveTextContent("Emailed to nia@example.org.");
      expect(linkDialog).not.toHaveTextContent(/doesn't send email/);
      expect(within(linkDialog).getByLabelText("Invite link")).toHaveValue(
        "http://localhost:5173/invite/abc",
      );
    });

    it("says when sending a reset link failed, and shows the link to copy", async () => {
      renderUsers({
        "GET /api/health": health(true),
        "POST /api/users/u1/link": {
          body: {
            link: RESET,
            delivery: { status: "failed", to: "ada@example.org", error: "Connection timed out" },
          },
        },
      });
      await userEvent.click(
        await screen.findByRole("button", { name: "New reset link for Ada Admin" }),
      );
      const dialog = await screen.findByRole("dialog", {
        name: "Password reset link for Ada Admin",
      });
      expect(within(dialog).getByRole("alert")).toHaveTextContent(
        "Sending the email failed: Connection timed out. Copy the link and send it yourself.",
      );
      expect(within(dialog).getByLabelText("Reset link")).toHaveValue(RESET.url);
    });

    it("keeps today's wording when the server sends no email", async () => {
      renderUsers({
        "GET /api/health": health(false),
        "POST /api/users/u1/link": { body: { link: RESET, delivery: null } },
      });
      await userEvent.click(
        await screen.findByRole("button", { name: "New reset link for Ada Admin" }),
      );
      const dialog = await screen.findByRole("dialog", {
        name: "Password reset link for Ada Admin",
      });
      expect(dialog).toHaveTextContent(
        "Karta doesn't send email: copy the link and send it to them.",
      );
      expect(within(dialog).queryByRole("alert")).not.toBeInTheDocument();
    });
  });
});

describe("deliveryFailedMessage", () => {
  it("does not double the full stop", () => {
    expect(deliveryFailedMessage("550 Mailbox unavailable.")).toBe(
      "Sending the email failed: 550 Mailbox unavailable. Copy the link and send it yourself.",
    );
  });
});
