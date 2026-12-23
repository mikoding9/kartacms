import { afterEach, describe, expect, it, vi } from "vitest";
import { renderAt } from "../test/utils.tsx";
import { FilesIndex } from "./FilesTabs.tsx";

const user = vi.hoisted(() => ({ publishes: false }));
vi.mock("../auth/RequireSession.tsx", () => ({
  useCurrentUser: () => ({ id: "u1", abilities: user.publishes ? ["manage_layers"] : [] }),
}));

afterEach(() => {
  user.publishes = false;
});

describe("FilesIndex", () => {
  it("opens Uploads for publishers and admins", async () => {
    user.publishes = true;
    const { current } = renderAt("/files", <FilesIndex />);
    await vi.waitFor(() => expect(current()).toBe("/files/uploads"));
  });

  it("opens Exports for everyone else", async () => {
    const { current } = renderAt("/files", <FilesIndex />);
    await vi.waitFor(() => expect(current()).toBe("/files/exports"));
  });
});
