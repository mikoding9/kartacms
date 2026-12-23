import { cleanup, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { renderAt, stubFetch } from "../test/utils.tsx";
import { chooseOption } from "../ui/testing.ts";
import { type AuditEvent, AuditLogPage, entityHref, entityTypeLabel } from "./AuditLogPage.tsx";

function event(overrides: Partial<AuditEvent>): AuditEvent {
  return {
    id: "a1",
    at: "2026-12-22T10:00:00Z",
    actor: { id: "u1", label: "ada@example.org" },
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

  it("shows the request details on demand", async () => {
    stubFetch({ "GET /api/audit": { body: { events: EVENTS, total: 3 } } });
    renderAt("/access/audit", <AuditLogPage />);
    const button = await screen.findByRole("button", { name: "Details: Created Editors" });
    await userEvent.setup().click(button);
    const popup = await screen.findByRole("dialog", { name: "Request details" });
    expect(popup).toHaveTextContent('"name": "Editors"');
  });

  it("asks the server for the chosen filter and sorts newest first", async () => {
    const { calls } = stubFetch({ "GET /api/audit": { body: { events: EVENTS, total: 3 } } });
    const { current } = renderAt("/access/audit", <AuditLogPage />);
    await screen.findByText("Roads");
    const first = new URL(calls[0]?.url ?? "", "http://x");
    expect(first.searchParams.get("sort")).toBe("-at");

    await chooseOption(screen.getByRole("combobox", { name: "Action" }), "Deleted");
    await waitFor(() => expect(current()).toContain("action=delete"));
    await waitFor(() => {
      const last = new URL(calls[calls.length - 1]?.url ?? "", "http://x");
      expect(last.searchParams.get("action")).toBe("delete");
    });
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
    expect(entityHref({ entityType: "style", entityId: "s1", action: "update" })).toBeNull();
  });
});
