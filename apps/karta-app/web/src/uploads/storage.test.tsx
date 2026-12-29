import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import type { MyStorage } from "../api/types.ts";
import { installationIsTighter, roomLeft, roomProblem, StorageLine } from "./storage.tsx";

const mine = (values: Partial<MyStorage> = {}): MyStorage => ({
  used: 40,
  unused: 0,
  unusedDays: null,
  limit: 100,
  ...values,
});
const file = { name: "roads.gpkg", size: 61 };

describe("how much may still be stored (D-196, D-263)", () => {
  it("is the smaller of what the person and the installation have left", () => {
    expect(roomLeft(undefined)).toBe(Infinity);
    expect(roomLeft(mine({ limit: null }))).toBe(Infinity);
    expect(roomLeft(mine())).toBe(60);
    const tight = mine({ installation: { used: 990, limit: 1000 } });
    expect(roomLeft(tight)).toBe(10);
    expect(installationIsTighter(tight)).toBe(true);
    const roomy = mine({ installation: { used: 100, limit: 1000 } });
    expect(roomLeft(roomy)).toBe(60);
    expect(installationIsTighter(roomy)).toBe(false);
    // An admin has no limit of their own, and the installation's.
    const admin = mine({ limit: null, installation: { used: 1200, limit: 1000 } });
    expect(roomLeft(admin)).toBe(0);
    expect(installationIsTighter(admin)).toBe(true);
  });

  it("says whose room is too small", () => {
    expect(roomProblem(file, 61)).toBeNull();
    expect(roomProblem(file, 60)).toBe(
      "“roads.gpkg” is 61 B, and you have 60 B of storage left. Delete files you no longer need, then try again.",
    );
    expect(roomProblem(file, 10, true)).toBe(
      "“roads.gpkg” is 61 B, and the whole installation has 10 B of storage left. Deleting files that are no longer needed makes room.",
    );
  });

  it("shows the person's own use, and the installation's where it has a limit", () => {
    const { container, rerender } = render(<StorageLine storage={mine({ limit: null })} />);
    expect(container).toBeEmptyDOMElement();
    rerender(<StorageLine storage={mine()} />);
    expect(container).toHaveTextContent(/^You use 40 B of 100 B\.$/);
    rerender(<StorageLine storage={mine({ installation: { used: 500, limit: 1000 } })} />);
    expect(container).toHaveTextContent(
      /^You use 40 B of 100 B\. The installation uses 500 B of 1000 B\.$/,
    );
    // Someone without a limit of their own, an admin too, sees the one that holds for them.
    rerender(
      <StorageLine storage={mine({ limit: null, installation: { used: 500, limit: 1000 } })} />,
    );
    expect(container).toHaveTextContent(/^The installation uses 500 B of 1000 B\.$/);
    rerender(
      <StorageLine storage={mine({ limit: null, installation: { used: 1000, limit: 1000 } })} />,
    );
    expect(
      screen.getByText(
        "The installation is full: it uses 1000 B of 1000 B. Deleting files that are no longer needed makes room.",
      ),
    ).toBeInTheDocument();
  });
});
