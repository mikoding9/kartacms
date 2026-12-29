import { act, render, renderHook, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { SWRConfig } from "swr";
import { afterEach, describe, expect, it, vi } from "vitest";
import { fetcher } from "../api/client.ts";
import type { MyStorage } from "../api/types.ts";
import { stubFetch } from "../test/utils.tsx";
import { hasLimit, roomLeft, roomProblem, StorageLine, useStorage } from "./storage.tsx";

const who = vi.hoisted(() => ({ role: "editor" }));
vi.mock("../auth/RequireSession.tsx", () => ({
  useCurrentUser: () => ({
    id: "u1",
    role: who.role,
    abilities: who.role === "admin" ? ["administer"] : [],
  }),
}));

afterEach(() => {
  who.role = "editor";
  vi.unstubAllGlobals();
});

const mine = (values: Partial<MyStorage> = {}): MyStorage => ({
  used: 40,
  unused: 0,
  unusedDays: null,
  limit: 100,
  ...values,
});
const file = { name: "roads.gpkg", size: 61 };
const OWN =
  "“roads.gpkg” is 61 B, and you have 60 B left of your 100 B. Delete files you no longer need, then try again.";

describe("how much may still be stored (D-196, D-263)", () => {
  it("is the smaller of what the person and the installation have left", () => {
    expect(roomLeft(undefined)).toBe(Infinity);
    expect(hasLimit(undefined)).toBe(false);
    expect(roomLeft(mine({ limit: null }))).toBe(Infinity);
    expect(roomLeft(mine())).toBe(60);
    expect(roomLeft(mine({ installation: { used: 990, limit: 1000 } }))).toBe(10);
    expect(roomLeft(mine({ installation: { used: 100, limit: 1000 } }))).toBe(60);
    // An admin has no limit of their own, and the installation's.
    const admin = mine({ limit: null, installation: { used: 1200, limit: 1000 } });
    expect(roomLeft(admin)).toBe(0);
    expect(hasLimit(admin)).toBe(true);
  });

  it("asks the person's own limit first, as the server does", () => {
    expect(roomProblem(file, undefined)).toBeNull();
    expect(roomProblem(file, mine({ used: 39 }))).toBeNull();
    expect(roomProblem(file, mine())).toBe(OWN);
    // Both refuse, and the installation has less: still the person's own, as the server says.
    expect(roomProblem(file, mine({ installation: { used: 990, limit: 1000 } }))).toBe(OWN);
    // What waits to be sent doesn't count yet, and is taken off both.
    expect(roomProblem({ name: "a.jpg", size: 30 }, mine(), { pending: 31 })).toMatch(
      /you have 29 B left of your 100 B/,
    );
  });

  it("says of a picture that the size is the smaller one's, not the file's", () => {
    const full = mine({ used: 0, installation: { used: 990, limit: 1000 } });
    expect(roomProblem({ name: "big.png", size: 33 }, full, { shrunk: true })).toBe(
      "“big.png” takes 33 B once made smaller, and the installation has 10 B left of its 1000 B. Ask an admin to make room.",
    );
  });

  it("says what the installation has left, and that it is full only when nothing is", () => {
    const some = mine({ used: 0, installation: { used: 990, limit: 1000 } });
    expect(roomProblem(file, some)).toBe(
      "“roads.gpkg” is 61 B, and the installation has 10 B left of its 1000 B. Ask an admin to make room.",
    );
    const full = mine({ installation: { used: 1000, limit: 1000 } });
    // Someone with files of their own can make room too.
    expect(roomProblem({ name: "a.jpg", size: 1 }, full)).toBe(
      "“a.jpg” is 1 B, and the installation is full. Ask an admin to make room, or delete files of yours that are no longer needed.",
    );
    // An admin is the one who can.
    expect(roomProblem({ name: "a.jpg", size: 1 }, { ...full, limit: null }, { admin: true })).toBe(
      "“a.jpg” is 1 B, and the installation is full. Delete files that are no longer needed.",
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
    // Short when full too: what to do is said by the refusal, once.
    rerender(
      <StorageLine storage={mine({ limit: null, installation: { used: 1000, limit: 1000 } })} />,
    );
    expect(container).toHaveTextContent(/^The installation uses 1000 B of 1000 B\.$/);
    expect(screen.queryByRole("link")).not.toBeInTheDocument();
  });

  it("gives an admin the way to the files that no layer uses, from nine tenths", () => {
    who.role = "admin";
    const at = (used: number) => mine({ limit: null, installation: { used, limit: 1000 } });
    const { rerender } = render(<StorageLine storage={at(899)} />);
    expect(screen.queryByRole("link")).not.toBeInTheDocument();
    rerender(<StorageLine storage={at(900)} />);
    expect(screen.getByRole("link", { name: "Files that no layer uses" })).toHaveAttribute(
      "href",
      "/files/uploads?unused=true",
    );
  });
});

describe("figures that are never old (D-263)", () => {
  const wrapper = ({ children }: { children: ReactNode }) => (
    // As the app: no reading again on focus, unless a hook asks for it.
    <SWRConfig
      value={{
        fetcher,
        dedupingInterval: 0,
        revalidateOnFocus: false,
        provider: () => new Map(),
        focusThrottleInterval: 0,
      }}
    >
      {children}
    </SWRConfig>
  );

  it("asks again when a file is chosen, and when the window has the focus back", async () => {
    let used = 40;
    const stub = stubFetch({ "GET /api/me/storage": () => ({ body: mine({ used }) }) });
    const { result } = renderHook(() => useStorage(), { wrapper });
    await waitFor(() => expect(result.current.storage?.used).toBe(40));
    expect(result.current.admin).toBe(false);

    // Someone made room meanwhile: the check runs on what is true now.
    used = 10;
    let now: MyStorage | undefined;
    await act(async () => {
      now = await result.current.fresh();
    });
    expect(now?.used).toBe(10);
    expect(roomProblem(file, now)).toBeNull();

    used = 25;
    const before = stub.calls.length;
    act(() => {
      window.dispatchEvent(new Event("focus"));
    });
    await waitFor(() => expect(result.current.storage?.used).toBe(25));
    expect(stub.calls.length).toBe(before + 1);
  });

  it("keeps the figures it has when asking again fails", async () => {
    let fail = false;
    stubFetch({
      "GET /api/me/storage": () => (fail ? { status: 500, body: {} } : { body: mine() }),
    });
    const { result } = renderHook(() => useStorage(), { wrapper });
    await waitFor(() => expect(result.current.storage?.used).toBe(40));
    fail = true;
    let now: MyStorage | undefined;
    await act(async () => {
      now = await result.current.fresh();
    });
    expect(now?.used).toBe(40);
  });
});
