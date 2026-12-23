import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { CurrentUserProvider } from "../auth/RequireSession.tsx";
import { ADMIN, EDITOR, PUBLISHER, VIEWER } from "../test/utils.tsx";
import { AdminOnly, ManagersOnly } from "./AdminOnly.tsx";

describe("AdminOnly", () => {
  it("shows admin pages to admins only", () => {
    const { rerender } = render(
      <CurrentUserProvider user={EDITOR}>
        <AdminOnly>
          <p>Users</p>
        </AdminOnly>
      </CurrentUserProvider>,
    );
    expect(screen.getByText("Only admins can see this.")).toBeInTheDocument();
    expect(screen.queryByText("Users")).not.toBeInTheDocument();
    rerender(
      <CurrentUserProvider user={ADMIN}>
        <AdminOnly>
          <p>Users</p>
        </AdminOnly>
      </CurrentUserProvider>,
    );
    expect(screen.getByText("Users")).toBeInTheDocument();
  });
});

describe("ManagersOnly (D-169)", () => {
  it.each([
    [ADMIN, true],
    [PUBLISHER, true],
    [EDITOR, false],
    [VIEWER, false],
  ])("opens its page to those who manage layers (%#)", (user, opens) => {
    render(
      <CurrentUserProvider user={user}>
        <ManagersOnly>
          <p>Jobs</p>
        </ManagersOnly>
      </CurrentUserProvider>,
    );
    expect(screen.queryByText("Jobs") !== null).toBe(opens);
    expect(screen.queryByText("Only publishers and admins can see this.") === null).toBe(opens);
  });
});
