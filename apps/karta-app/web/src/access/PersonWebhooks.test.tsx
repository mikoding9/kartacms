/** The webhooks of someone who is about to be no admin any more, in each dialog (D-224). */
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { UserJson, Webhook } from "../api/types.ts";
import { CurrentUserProvider } from "../auth/RequireSession.tsx";
import { ADMIN, findToast, renderAt, type StubRoutes, stubFetch } from "../test/utils.tsx";
import { UsersPage } from "./UsersPage.tsx";

afterEach(() => vi.unstubAllGlobals());

const person = (id: string, name: string): UserJson => ({
  id,
  name,
  email: `${id}@example.org`,
  role: "admin",
  teams: [],
  personalTeam: null,
  status: "active",
  hasPassword: true,
  invitePending: false,
  storageUsed: 0,
  signsInWith: ["password"],
  deletionStarted: false,
  createdAt: "2026-12-01T10:00:00Z",
});
const VI = person("u3", "Vi");
const BOB = person("u4", "Bob");

const hook = (name: string, by: UserJson | null, enabled = true): Webhook => ({
  id: name,
  name,
  url: `https://${name.toLowerCase()}.example.org/T0/s3cret?token=abc`,
  events: ["map.updated"],
  layerIds: null,
  enabled,
  stopped: false,
  stoppedAt: null,
  failingSince: null,
  lastDelivery: null,
  createdAt: "2026-12-20T10:00:00Z",
  createdBy: by && { id: by.id, name: by.name },
  createdByActiveAdmin: by !== null,
});
const HOOKS = [hook("Portal", VI), hook("Old", VI, false), hook("Chat", BOB), hook("Lost", null)];
const LIST = "Webhooks this person set up";
const BOX = "Turn these off too";

function open(routes: StubRoutes = {}) {
  const stub = stubFetch({
    "GET /api/users": { body: { users: [VI, BOB], limit: null } },
    "GET /api/teams": { body: { teams: [] } },
    "GET /api/webhooks": { body: { webhooks: HOOKS } },
    "GET /api/users/u3/data": { status: 500, body: { error: "x", message: "No data." } },
    "PATCH /api/users/u3": { body: { user: VI } },
    "PATCH /api/users/u4": { body: { user: BOB } },
    "DELETE /api/users/u3": { body: { status: "deleted", deleted: {} } },
    ...routes,
  });
  renderAt(
    "/access/users",
    <CurrentUserProvider user={ADMIN}>
      <UsersPage />
    </CurrentUserProvider>,
  );
  const sent = () =>
    stub.calls.filter((c) => c.method !== "GET").map((c) => [c.method, c.url, c.body]);
  return { sent };
}
async function choose(action: string, role: "dialog" | "alertdialog" = "dialog") {
  await userEvent.click(await screen.findByRole("button", { name: "Actions for Vi" }));
  await userEvent.click(await screen.findByRole("menuitem", { name: action }));
  // By name: a toast is a dialog too.
  return within(await screen.findByRole(role, { name: /Vi\b/ }));
}
const press = (dialog: ReturnType<typeof within>, name: string) =>
  userEvent.click(dialog.getByRole("button", { name }));

describe("webhooks of someone who stops being an admin (D-224)", () => {
  it("lists those that are on when disabling, by host, and turns off only what is ticked", async () => {
    const { sent } = open();
    const dialog = await choose("Disable", "alertdialog");
    const items = within(await dialog.findByRole("list", { name: LIST })).getAllByRole("listitem");
    expect(items.map((item) => item.textContent)).toEqual(["Portal (portal.example.org)"]);
    expect(document.body.innerHTML).not.toContain("s3cret");
    expect(dialog.getByText("Otherwise they keep sending.")).toBeVisible();
    expect(dialog.getByRole("checkbox", { name: BOX })).not.toBeChecked();
    await userEvent.click(dialog.getByRole("checkbox", { name: BOX }));
    await press(dialog, "Disable");
    await findToast("Vi was disabled.");
    expect(sent()).toEqual([
      ["PATCH", "/api/users/u3", { status: "disabled", turnOffWebhooks: true }],
    ]);
  });

  it("sends nothing about them without the tick", async () => {
    const { sent } = open();
    const dialog = await choose("Disable", "alertdialog");
    await dialog.findByRole("list", { name: LIST });
    await press(dialog, "Disable");
    await waitFor(() =>
      expect(sent()).toEqual([["PATCH", "/api/users/u3", { status: "disabled" }]]),
    );
  });

  it("asks in the role dialog only when the admin role goes", async () => {
    const { sent } = open();
    const dialog = await choose("Role and teams");
    expect(dialog.queryByRole("list", { name: LIST })).toBeNull();
    await userEvent.click(dialog.getByRole("radio", { name: "Editor" }));
    await userEvent.click(await dialog.findByRole("checkbox", { name: BOX }));
    // Back and forth: the tick was for what was shown then.
    await userEvent.click(dialog.getByRole("radio", { name: "Admin" }));
    expect(dialog.queryByRole("checkbox", { name: BOX })).toBeNull();
    await userEvent.click(dialog.getByRole("radio", { name: "Editor" }));
    expect(await dialog.findByRole("checkbox", { name: BOX })).not.toBeChecked();
    await userEvent.click(dialog.getByRole("checkbox", { name: BOX }));
    await press(dialog, "Save");
    await waitFor(() =>
      expect(sent()).toEqual([
        ["PATCH", "/api/users/u3", { role: "editor", turnOffWebhooks: true }],
      ]),
    );
  });

  it("asks when deleting, and also for Disable instead", async () => {
    const { sent } = open();
    let dialog = await choose("Delete");
    await userEvent.click(await dialog.findByRole("checkbox", { name: BOX }));
    await press(dialog, "Disable instead");
    await findToast("Vi was disabled.");
    dialog = await choose("Delete");
    await userEvent.click(await dialog.findByRole("checkbox", { name: BOX }));
    await waitFor(() => expect(dialog.getByRole("button", { name: "Delete user" })).toBeEnabled());
    await press(dialog, "Delete user");
    await findToast("Vi was deleted.");
    expect(sent()).toEqual([
      ["PATCH", "/api/users/u3", { status: "disabled", turnOffWebhooks: true }],
      ["DELETE", "/api/users/u3?turnOffWebhooks=true", undefined],
    ]);
  });

  it("names whose each is when disabling several, and starts without a tick again", async () => {
    const { sent } = open();
    for (const name of ["Vi", "Bob"]) {
      await userEvent.click(await screen.findByRole("checkbox", { name: `Select ${name}` }));
    }
    const ask = async () => {
      await userEvent.click(await screen.findByRole("button", { name: "Disable" }));
      return within(await screen.findByRole("alertdialog", { name: "Disable 2 users?" }));
    };
    let dialog = await ask();
    const list = await dialog.findByRole("list", { name: "Webhooks these people set up" });
    expect(list).toHaveTextContent("Portal (portal.example.org), by Vi");
    expect(list).toHaveTextContent("Chat (chat.example.org), by Bob");
    await userEvent.click(dialog.getByRole("checkbox", { name: BOX }));
    await press(dialog, "Cancel");
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    dialog = await ask();
    expect(dialog.getByRole("checkbox", { name: BOX })).not.toBeChecked();
    await userEvent.click(dialog.getByRole("checkbox", { name: BOX }));
    await press(dialog, "Disable");
    await findToast("Disabled 2 users.");
    const body = { status: "disabled", turnOffWebhooks: true };
    expect(sent()).toEqual([
      ["PATCH", "/api/users/u4", body],
      ["PATCH", "/api/users/u3", body],
    ]);
  });

  it("shows nothing when there are none", async () => {
    open({ "GET /api/webhooks": { body: { webhooks: [hook("Chat", BOB)] } } });
    const dialog = await choose("Disable", "alertdialog");
    await waitFor(() => expect(dialog.getByRole("button", { name: "Disable" })).toBeEnabled());
    expect(dialog.queryByText(/webhook/i)).toBeNull();
    expect(dialog.queryByRole("checkbox")).toBeNull();
  });

  it("says when they can't be looked up, and lets the admin go on", async () => {
    const { sent } = open({
      "GET /api/webhooks": { status: 500, body: { error: "x", message: "No." } },
    });
    const dialog = await choose("Disable", "alertdialog");
    expect(await dialog.findByText(/could not be looked up/)).toBeVisible();
    await press(dialog, "Disable");
    await waitFor(() => expect(sent()).toHaveLength(1));
  });
});
