import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import type { CurrentUser } from "../api/types.ts";
import { can } from "../auth/can.ts";
import { CurrentUserProvider } from "../auth/RequireSession.tsx";
import { ADMIN, EDITOR } from "../test/utils.tsx";
import { NoTeamNote } from "./NoTeamNote.tsx";

const show = (user: CurrentUser) =>
  render(
    <CurrentUserProvider user={user}>
      <NoTeamNote />
    </CurrentUserProvider>,
  );
const TEXT = "You're not in a team yet, so you see public layers only.";

describe("NoTeamNote (D-165)", () => {
  it("shows for someone in no team", () => {
    show({ ...EDITOR, teams: [] });
    expect(screen.getByText(TEXT)).toBeInTheDocument();
  });

  it("does not show in a team, or for an admin", () => {
    show(EDITOR);
    show(ADMIN);
    expect(screen.queryByText(TEXT)).toBeNull();
  });
});

describe("can", () => {
  it("asks for the ability, and says no when nobody is signed in", () => {
    expect(can(EDITOR, "edit_features")).toBe(true);
    expect(can(EDITOR, "administer")).toBe(false);
    expect(can(null, "administer")).toBe(false);
  });
});
