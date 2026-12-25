import { screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { PermissionJson, TeamDetail, TeamJson, UserJson } from "../api/types.ts";
import { CurrentUserProvider } from "../auth/RequireSession.tsx";
import { ADMIN, findToast, renderAt, type StubRoutes, stubFetch } from "../test/utils.tsx";
import { chooseOption } from "../ui/testing.ts";
import { TeamPage } from "./TeamPage.tsx";
import { TeamsPage } from "./TeamsPage.tsx";

afterEach(() => vi.unstubAllGlobals());

const FIELD: TeamJson = {
  id: "t-field",
  name: "Field",
  description: "Crews in the north",
  canMakePublic: false,
  personal: false,
  personalUserId: null,
  memberCount: 1,
  layerCount: 1,
  mapCount: 1,
  createdAt: "2026-12-01T10:00:00Z",
};

const VERA = {
  id: "u3",
  name: "Vera Viewer",
  email: "vera@example.org",
  role: "viewer",
  status: "active",
} as const;

const DETAIL: TeamDetail = {
  ...FIELD,
  members: [VERA],
  maps: [{ id: "m1", slug: "city", title: "City parks", grants: true }],
};

const PERMISSION: PermissionJson = {
  id: "p1",
  teamId: "t-field",
  teamName: "Field",
  layerId: "l1",
  layerSlug: "roads",
  layerTitle: "Roads",
  action: "read",
  manage: false,
  export: true,
  write: false,
  rowFilter: { attr: "status", op: "eq", value: "open" },
  rowFilterText: "status is open",
  createdAt: "",
  updatedAt: "",
};

const user = (overrides: Partial<UserJson>): UserJson => ({
  ...VERA,
  teams: [],
  personalTeam: null,
  hasPassword: true,
  invitePending: false,
  storageUsed: 0,
  signsInWith: ["password"],
  deletionStarted: false,
  createdAt: "",
  ...overrides,
});

const ROUTES: StubRoutes = {
  "GET /api/teams": { body: { teams: [FIELD] } },
  "GET /api/teams/t-field": { body: { team: DETAIL } },
  "GET /api/teams/t-field/permissions": { body: { permissions: [PERMISSION] } },
  "GET /api/users": {
    body: {
      users: [
        user({ teams: [{ id: "t-field", name: "Field" }] }),
        user({ id: "u4", name: "Nia New", email: "nia@example.org" }),
        user({ id: "u5", name: "Omar Old", email: "omar@example.org" }),
      ],
    },
  },
};

function renderPage(path: string, ui: React.ReactNode, routes: StubRoutes = {}) {
  const stub = stubFetch({ ...ROUTES, ...routes });
  return {
    ...stub,
    ...renderAt(path, <CurrentUserProvider user={ADMIN}>{ui}</CurrentUserProvider>),
  };
}

describe("TeamsPage (D-165)", () => {
  it("lists the teams with their counts, each linking to its page", async () => {
    renderPage("/access/teams", <TeamsPage />);
    const row = await screen.findByRole("row", { name: "Field" });
    expect(within(row).getByRole("link", { name: "Field" })).toHaveAttribute(
      "href",
      "/access/teams/t-field",
    );
    expect(within(row).getByText("Crews in the north")).toBeInTheDocument();
    expect(within(row).getAllByRole("cell", { name: "1" })).toHaveLength(3);
  });

  it("marks a team that was made with someone's account (D-195)", async () => {
    const own = { ...FIELD, id: "t-own", name: "Kim Lee", personal: true, personalUserId: "u9" };
    renderPage("/access/teams", <TeamsPage />, {
      "GET /api/teams": { body: { teams: [FIELD, own] } },
    });
    const row = await screen.findByRole("row", { name: "Kim Lee" });
    expect(within(row).getByText("Personal")).toBeInTheDocument();
    const other = screen.getByRole("row", { name: "Field" });
    expect(within(other).queryByText("Personal")).toBeNull();
  });

  it("creates a team and opens its page", async () => {
    const { calls, current } = renderPage("/access/teams?add=1", <TeamsPage />, {
      "POST /api/teams": {
        status: 201,
        body: { team: { ...FIELD, id: "t-new", name: "Planning" } },
      },
    });
    const dialog = await screen.findByRole("dialog", { name: "New team" });
    await userEvent.type(within(dialog).getByLabelText("Name"), " Planning ");
    await userEvent.click(within(dialog).getByRole("button", { name: "Create team" }));
    await findToast("“Planning” was created.");
    expect(calls.find((call) => call.method === "POST")?.body).toEqual({
      name: "Planning",
      description: null,
      canMakePublic: false,
    });
    expect(current()).toBe("/access/teams/t-new");
  });

  it("lets a team make layers and maps public (D-170)", async () => {
    const { calls } = renderPage("/access/teams", <TeamsPage />, {
      "PATCH /api/teams/t-field": { body: { team: { ...FIELD, canMakePublic: true } } },
    });
    await userEvent.click(await screen.findByRole("button", { name: "Edit Field" }));
    const dialog = await screen.findByRole("dialog", { name: "Edit “Field”" });
    const box = within(dialog).getByRole("checkbox", { name: "Can make public" });
    expect(box).not.toBeChecked();
    expect(box).toHaveAccessibleDescription(/to everyone on the web/);
    await userEvent.click(box);
    await userEvent.click(within(dialog).getByRole("button", { name: "Save" }));
    await vi.waitFor(() =>
      expect(calls.find((call) => call.method === "PATCH")?.body).toMatchObject({
        name: "Field",
        canMakePublic: true,
      }),
    );
  });

  it("puts a taken name on the field", async () => {
    renderPage("/access/teams", <TeamsPage />, {
      "PATCH /api/teams/t-field": { status: 409, body: { error: "team_name_taken", message: "x" } },
    });
    await userEvent.click(await screen.findByRole("button", { name: "Edit Field" }));
    const dialog = await screen.findByRole("dialog", { name: "Edit “Field”" });
    await userEvent.type(within(dialog).getByLabelText("Name"), "s");
    await userEvent.click(within(dialog).getByRole("button", { name: "Save" }));
    expect(await within(dialog).findByText("Another team has this name.")).toBeInTheDocument();
  });

  it("lists members, layers and maps before deleting", async () => {
    const { calls } = renderPage("/access/teams", <TeamsPage />, {
      "DELETE /api/teams/t-field": { status: 204 },
    });
    await userEvent.click(await screen.findByRole("button", { name: "Delete Field" }));
    const dialog = await screen.findByRole("alertdialog", { name: "Delete “Field”?" });
    expect(await within(dialog).findByText("Vera Viewer")).toBeInTheDocument();
    expect(within(dialog).getByText("Roads")).toBeInTheDocument();
    expect(within(dialog).getByText("City parks")).toBeInTheDocument();
    await userEvent.click(within(dialog).getByRole("button", { name: "Delete team" }));
    await findToast("“Field” was deleted.");
    expect(calls.some((call) => call.method === "DELETE")).toBe(true);
  });

  it("does not delete while it can't say what the team has", async () => {
    renderPage("/access/teams", <TeamsPage />, {
      "GET /api/teams/t-field": { status: 500, body: { error: "x", message: "Broken." } },
    });
    await userEvent.click(await screen.findByRole("button", { name: "Delete Field" }));
    const dialog = await screen.findByRole("alertdialog");
    expect(await within(dialog).findByText("Broken.")).toBeInTheDocument();
    expect(within(dialog).getByRole("button", { name: "Delete team" })).toBeDisabled();
  });
});

describe("TeamPage (D-165)", () => {
  it("shows members, layers with their permissions, and shared maps", async () => {
    renderPage("/access/teams/t-field", <TeamPage id="t-field" />);
    expect(await screen.findByRole("heading", { name: "Field", level: 1 })).toBeInTheDocument();
    const vera = screen.getByRole("row", { name: "Vera Viewer" });
    expect(within(vera).getByText("Viewer")).toBeInTheDocument();
    const roads = await screen.findByRole("row", { name: "Roads" });
    expect(roads).toHaveTextContent("Rows where status is open");
    const cells = within(roads).getAllByRole("cell");
    // Exports, Edits, Manages.
    expect(within(cells[2] as HTMLElement).getByRole("img", { name: "Yes" })).toBeInTheDocument();
    expect(cells.slice(3).map((cell) => cell.textContent)).toEqual(["No", "No"]);
    expect(within(roads).getByRole("link")).toHaveAttribute("href", "/layers/l1/permissions");
    const maps = screen.getByRole("list", { name: "Shared maps" });
    expect(within(maps).getByRole("link", { name: "City parks" })).toHaveAttribute(
      "href",
      "/maps/m1",
    );
  });

  it("adds several people at once, offering only those not in it", async () => {
    const { calls } = renderPage("/access/teams/t-field", <TeamPage id="t-field" />, {
      "PUT /api/teams/t-field/members/u4": { status: 204 },
      "PUT /api/teams/t-field/members/u5": { status: 204 },
    });
    const picker = await screen.findByRole("combobox", { name: "Add people" });
    await chooseOption(picker, "Nia New (nia@example.org)");
    expect(screen.queryByRole("option", { name: /Vera/ })).toBeNull();
    await chooseOption(picker, "Omar Old (omar@example.org)");
    await userEvent.click(screen.getByRole("button", { name: "Add" }));
    await findToast("Added 2 people.");
    expect(calls.filter((call) => call.method === "PUT").map((call) => call.path)).toEqual([
      "/api/teams/t-field/members/u4",
      "/api/teams/t-field/members/u5",
    ]);
  });

  it("says why someone could not be added", async () => {
    renderPage("/access/teams/t-field", <TeamPage id="t-field" />, {
      "PUT /api/teams/t-field/members/u4": {
        status: 422,
        body: { error: "too_many_teams", message: "x" },
      },
    });
    const picker = await screen.findByRole("combobox", { name: "Add people" });
    await chooseOption(picker, "Nia New (nia@example.org)");
    await userEvent.click(screen.getByRole("button", { name: "Add" }));
    expect(await findToast("One person can be in at most 20 teams.")).toBeInTheDocument();
  });

  it("removes a member", async () => {
    const { calls } = renderPage("/access/teams/t-field", <TeamPage id="t-field" />, {
      "DELETE /api/teams/t-field/members/u3": { status: 204 },
    });
    await userEvent.click(await screen.findByRole("button", { name: "Remove Vera Viewer" }));
    await findToast("Vera Viewer was removed from the team.");
    expect(calls.some((call) => call.method === "DELETE")).toBe(true);
  });

  it("says when the team is gone", async () => {
    renderPage("/access/teams/t-gone", <TeamPage id="t-gone" />, {
      "GET /api/teams/t-gone": { status: 404, body: { error: "team_not_found", message: "x" } },
    });
    expect(await screen.findByText("Team not found")).toBeInTheDocument();
  });
});
