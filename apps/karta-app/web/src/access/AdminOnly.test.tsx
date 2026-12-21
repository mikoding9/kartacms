import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { CurrentUserProvider } from "../auth/RequireSession.tsx";
import { ADMIN, EDITOR } from "../test/utils.tsx";
import { AdminOnly } from "./AdminOnly.tsx";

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
