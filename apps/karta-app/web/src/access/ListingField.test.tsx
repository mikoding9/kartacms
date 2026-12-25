import { render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ListingField } from "./ListingField.tsx";

const user = vi.hoisted(() => ({ listsAll: false }));
vi.mock("../auth/RequireSession.tsx", () => ({ useCurrentUser: () => user }));

beforeEach(() => {
  user.listsAll = false;
});

const field = (canAdminister: boolean) =>
  render(
    <ListingField
      what="map"
      listed={false}
      canAdminister={canAdminister}
      onChange={async () => undefined}
    />,
  );

describe("ListingField (D-208)", () => {
  it("lets an admin list it, and tells others that an admin can", () => {
    const { unmount } = field(true);
    expect(screen.getByRole("checkbox", { name: /List it/ })).not.toBeChecked();
    unmount();
    field(false);
    expect(screen.getByText(/An admin can list it/)).toBeInTheDocument();
  });

  it("has nothing to tick while everything public is listed", () => {
    user.listsAll = true;
    const { unmount } = field(true);
    expect(screen.queryByRole("checkbox")).not.toBeInTheDocument();
    expect(screen.getByText(/lists everything public.*Settings › Catalogue/)).toBeInTheDocument();
    unmount();
    field(false);
    expect(screen.queryByText(/Settings › Catalogue/)).not.toBeInTheDocument();
  });
});
