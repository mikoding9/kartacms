import { cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { renderAt, stubFetch } from "../test/utils.tsx";
import { chooseOption } from "../ui/testing.ts";
import {
  type AuditEvent,
  AuditLogPage,
  actionLabel,
  entityHref,
  entityTypeLabel,
} from "./AuditLogPage.tsx";

function event(overrides: Partial<AuditEvent>): AuditEvent {
  return {
    id: "a1",
    at: "2026-12-22T10:00:00Z",
    actor: { id: "u1", label: "ada@example.org" },
    key: null,
    action: "update",
    entityType: "layer",
    entityId: "l1",
    title: "Roads",
    method: "PATCH",
    route: "/api/layers/:id",
    status: 200,
    details: null,
    ...overrides,
  };
}

const EVENTS = [
  event({}),
  event({
    id: "a2",
    action: "delete",
    entityType: "map",
    entityId: "m1",
    title: "Old map",
    method: "DELETE",
    route: "/api/maps/:id",
    status: 204,
  }),
  event({
    id: "a3",
    actor: null,
    action: "create",
    entityType: "team",
    entityId: "r9",
    title: "Editors",
    details: { name: "Editors" },
  }),
];

beforeEach(() => localStorage.clear());

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("AuditLogPage (D-145)", () => {
  it.each([
    ["recipe.create", "Started a layer from other layers"],
    ["recipe.update", "Changed the recipe"],
    ["recipe.run", "Started making the layer again"],
    ["recipe.stop", "Stopped the recipe"],
    ["recipe.remove", "Removed the recipe"],
  ])("has words for %s (D-253)", (action, label) => {
    expect(actionLabel(action, "layer")).toBe(label);
  });

  it("shows who did what, linking what still exists", async () => {
    stubFetch({ "GET /api/audit": { body: { events: EVENTS, total: 3 } } });
    renderAt("/access/audit", <AuditLogPage />);
    const table = await screen.findByRole("table", { name: "Audit log" });
    await within(table).findByText("Roads");
    const rows = within(table).getAllByRole("row").slice(1);
    expect(rows).toHaveLength(3);

    expect(rows[0]).toHaveTextContent("ada@example.org");
    expect(rows[0]).toHaveTextContent("Updated");
    expect(within(rows[0] as HTMLElement).getByRole("link", { name: "Roads" })).toHaveAttribute(
      "href",
      "/layers/l1",
    );
    // A deleted item has no page left.
    expect(within(rows[1] as HTMLElement).queryByRole("link")).toBeNull();
    expect(rows[1]).toHaveTextContent("Old map");
    expect(rows[2]).toHaveTextContent("System");

    // The route column is hidden until asked for.
    expect(within(table).queryByText("PATCH /api/layers/:id")).toBeNull();
  });

  it("says that a password was set through a link, or changed (D-223)", async () => {
    const own = { entityType: "user", entityId: "u1", title: "ada@example.org" };
    const events = [
      event({ ...own, id: "p1", action: "set_password", details: { via: "reset_link" } }),
      event({ ...own, id: "p2", action: "change_password" }),
    ];
    stubFetch({ "GET /api/audit": { body: { events, total: 2 } } });
    renderAt("/access/audit", <AuditLogPage />);
    const table = await screen.findByRole("table", { name: "Audit log" });
    expect(await within(table).findByText("Set a password")).toBeInTheDocument();
    expect(within(table).getByText("Changed the password")).toBeInTheDocument();
    await userEvent.click(within(table).getByRole("button", { name: /^Details: Set a password/ }));
    expect(await screen.findByText("Reset link")).toBeInTheDocument();
  });

  it("shows the request details on demand", async () => {
    stubFetch({ "GET /api/audit": { body: { events: EVENTS, total: 3 } } });
    renderAt("/access/audit", <AuditLogPage />);
    const button = await screen.findByRole("button", { name: "Details: Created Editors" });
    await userEvent.setup().click(button);
    const popup = await screen.findByRole("dialog", { name: "Details" });
    // Nothing to say in words, so the raw data is open.
    expect(popup).toHaveTextContent('"name": "Editors"');
  });

  it("names the key a change was made with (D-173)", async () => {
    const events = [
      event({ id: "k1", key: { name: "Nightly load", prefix: "abcdefgh23" } }),
      event({ id: "k2", title: "Lakes" }),
    ];
    stubFetch({ "GET /api/audit": { body: { events, total: 2 } } });
    renderAt("/access/audit", <AuditLogPage />);
    const [cell] = await screen.findAllByRole("cell", { name: /ada@example\.org/ });
    expect(cell).toHaveTextContent("ada@example.orgwith key “Nightly load” karta_abcdefgh23_…");
    expect(screen.getAllByText(/with key/)).toHaveLength(1);
  });

  it("says what single sign-on changed, and who was in a deleted team (D-168)", async () => {
    const events = [
      event({
        id: "s1",
        actor: { id: null, label: "Single sign-on" },
        entityType: "user",
        title: "Ivy",
        details: {
          via: "single_sign_on",
          role: { from: "viewer", to: "editor" },
          teamsAdded: [{ id: "t1", name: "Field" }],
          teamsRemoved: [
            { id: "t2", name: "Planning" },
            { id: "t3", name: "Roads" },
          ],
        },
      }),
      event({
        id: "s2",
        action: "delete",
        entityType: "team",
        title: "Dissolved",
        details: { members: [{ id: "u1", name: "Abe", email: "abe@example.org" }] },
      }),
    ];
    stubFetch({ "GET /api/audit": { body: { events, total: 2 } } });
    renderAt("/access/audit", <AuditLogPage />);
    const button = await screen.findByRole("button", { name: "Details: Updated Ivy" });
    expect(button.closest("tr")).toHaveTextContent("Single sign-on");
    await userEvent.click(button);
    const lines = (popup: HTMLElement) =>
      within(popup)
        .getAllByRole("term")
        .map((term) => `${term.textContent}: ${term.nextElementSibling?.textContent}`);
    expect(lines(await screen.findByRole("dialog", { name: "Details" }))).toEqual([
      "Through: Single sign-on",
      "Role: Viewer → Editor",
      "Added to: Field",
      "Removed from: Planning, Roads",
    ]);
    expect(screen.queryByText(/single_sign_on/)).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "Raw data" }));
    expect(await screen.findByText(/single_sign_on/)).toBeInTheDocument();
    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await userEvent.click(screen.getByRole("button", { name: "Details: Deleted Dissolved" }));
    expect(lines(await screen.findByRole("dialog", { name: "Details" }))).toEqual(["Members: Abe"]);
  });

  it("names a renamed field, old and new (D-178)", async () => {
    const renamed = event({
      action: "rename",
      entityType: "field",
      entityId: "area",
      title: "area",
      details: { parent: { type: "layer", id: "l1" }, newName: "size" },
    });
    stubFetch({ "GET /api/audit": { body: { events: [renamed], total: 1 } } });
    renderAt("/access/audit", <AuditLogPage />);
    const button = await screen.findByRole("button", { name: "Details: Renamed area" });
    expect(button.closest("tr")).toHaveTextContent("Fieldarea");
    await userEvent.click(button);
    expect(await screen.findByRole("term")).toHaveTextContent("New name");
    expect(screen.getByRole("definition")).toHaveTextContent("size");
    expect(screen.getByRole("link", { name: "Open the layer it belongs to" })).toHaveAttribute(
      "href",
      "/layers/l1",
    );
  });

  it("says what was done to a version of a map (D-217)", async () => {
    const of = { entityType: "map_version", entityId: "v1", title: "Launch" };
    const details = { parent: { type: "map", id: "m1" } };
    const events = [
      event({ ...of, id: "1", action: "update", details }),
      event({ ...of, id: "2", action: "restore", details }),
    ];
    stubFetch({ "GET /api/audit": { body: { events, total: 2 } } });
    renderAt("/access/audit", <AuditLogPage />);
    const named = await screen.findByRole("button", { name: "Details: Changed the name Launch" });
    expect(named.closest("tr")).toHaveTextContent("Map versionLaunch");
    expect(screen.getByRole("button", { name: "Details: Restored Launch" })).toBeInTheDocument();
    await userEvent.click(named);
    expect(await screen.findByRole("link", { name: "Open the map it belongs to" })).toHaveAttribute(
      "href",
      "/maps/m1",
    );
  });

  it("asks the server for the chosen filter and sorts newest first", async () => {
    const { calls } = stubFetch({ "GET /api/audit": { body: { events: EVENTS, total: 3 } } });
    const { current } = renderAt("/access/audit", <AuditLogPage />);
    await screen.findByText("Roads");
    const first = new URL(calls.find((c) => c.path === "/api/audit")?.url ?? "", "http://x");
    expect(first.searchParams.get("sort")).toBe("-at");

    await chooseOption(screen.getByRole("combobox", { name: "Action" }), "Deleted");
    await waitFor(() => expect(current()).toContain("action=delete"));
    await waitFor(() => {
      const last = new URL(calls[calls.length - 1]?.url ?? "", "http://x");
      expect(last.searchParams.get("action")).toBe("delete");
    });
  });

  it("filters by person and by day, in the reader's own time (D-198)", async () => {
    const { calls } = stubFetch({
      "GET /api/audit": { body: { events: EVENTS, total: 3 } },
      "GET /api/users": {
        body: { users: [{ id: "u1", name: "Ada", email: "ada@example.org" }], limit: null },
      },
    });
    const { current } = renderAt("/access/audit", <AuditLogPage />);
    const asked = () =>
      new URL(calls.findLast((c) => c.path === "/api/audit")?.url ?? "", "http://x").searchParams;
    await screen.findByText("Roads");
    await chooseOption(screen.getByRole("combobox", { name: "Who" }), "ada@example.org");
    await waitFor(() => expect(asked().get("actor")).toBe("u1"));

    const today = new Date();
    today.setHours(0, 0, 0, 0);
    await chooseOption(screen.getByRole("combobox", { name: "When" }), "Today");
    await waitFor(() => expect(asked().get("from")).toBe(today.toISOString()));
    expect(screen.queryByLabelText("From")).toBeNull();

    await chooseOption(screen.getByRole("combobox", { name: "When" }), "Between dates");
    fireEvent.change(screen.getByLabelText("From"), { target: { value: "2026-12-01" } });
    fireEvent.change(screen.getByLabelText("To"), { target: { value: "2026-12-03" } });
    // The last day counts whole.
    await waitFor(() => expect(asked().get("to")).toBe(new Date(2026, 11, 4).toISOString()));
    expect(asked().get("from")).toBe(new Date(2026, 11, 1).toISOString());
    expect(current()).toContain("from=2026-12-01&to=2026-12-03");

    await chooseOption(screen.getByRole("combobox", { name: "When" }), "When: all");
    await waitFor(() => expect(current()).not.toContain("from="));
  });
});

describe("entityHref", () => {
  it("leads to a team, and names a role from before teams without a link (D-165)", () => {
    expect(entityHref({ entityType: "team", entityId: "t1", action: "update" })).toBe(
      "/access/teams/t1",
    );
    expect(entityTypeLabel("role")).toBe("Role");
    expect(entityHref({ entityType: "role", entityId: "t1", action: "update" })).toBeNull();
  });

  it("leads to the item's page, or its list when it has no page of its own", () => {
    expect(entityHref({ entityType: "job", entityId: "j1", action: "update" })).toBe("/jobs/j1");
    expect(entityHref({ entityType: "user", entityId: "u1", action: "update" })).toBe(
      "/access/users",
    );
    expect(entityHref({ entityType: "layer", entityId: "l1", action: "delete" })).toBeNull();
    expect(entityHref({ entityType: "webhook", entityId: "w1", action: "stop" })).toBe(
      "/settings/webhooks/w1",
    );
    expect(entityHref({ entityType: "style", entityId: "s1", action: "update" })).toBeNull();
  });
});
