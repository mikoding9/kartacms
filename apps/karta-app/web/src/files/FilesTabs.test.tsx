import { afterEach, describe, expect, it, vi } from "vitest";
import { renderAt } from "../test/utils.tsx";
import { FilesIndex } from "./FilesTabs.tsx";

const user = vi.hoisted(() => ({ canAdminister: false }));
vi.mock("../auth/RequireSession.tsx", () => ({
  useCurrentUser: () => ({ id: "u1", abilities: user.canAdminister ? ["administer"] : [] }),
}));

afterEach(() => {
  user.canAdminister = false;
});

describe("FilesIndex", () => {
  it("opens Uploads for admins", async () => {
    user.canAdminister = true;
    const { current } = renderAt("/files", <FilesIndex />);
    await vi.waitFor(() => expect(current()).toBe("/files/uploads"));
  });

  it("opens Exports for everyone else", async () => {
    const { current } = renderAt("/files", <FilesIndex />);
    await vi.waitFor(() => expect(current()).toBe("/files/exports"));
  });
});
