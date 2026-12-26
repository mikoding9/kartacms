import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { PersonDataJson, UserJson } from "../api/types.ts";
import { CurrentUserProvider } from "../auth/RequireSession.tsx";
import { ADMIN, renderAt } from "../test/utils.tsx";
import { UsersPage } from "./UsersPage.tsx";

afterEach(() => vi.unstubAllGlobals());

const VI: UserJson = {
  id: "u3",
  name: "Vi",
  email: "vi@example.org",
  role: "publisher",
  teams: [],
  personalTeam: { id: "t3", name: "Personal Vi" },
  status: "active",
  hasPassword: true,
  invitePending: false,
  storageUsed: 0,
  signsInWith: ["password"],
  deletionStarted: false,
  createdAt: "2026-12-01T10:00:00Z",
};

const NOTHING: PersonDataJson = {
  started: false,
  team: null,
  layers: [],
  maps: [],
  files: [],
  fileBytes: 0,
  attachments: { count: 0, bytes: 0 },
  loading: 0,
  exports: 0,
  keys: 0,
  stays: [],
  otherMaps: [],
  fingerprint: "f0",
};
const DATA: PersonDataJson = {
  ...NOTHING,
  team: { id: "t3", name: "Personal Vi", otherMembers: 1 },
  layers: [
    {
      id: "l1",
      slug: "trees",
      title: "Trees",
      visibility: "public",
      sourceType: "upload",
      readers: ["Field"],
    },
    {
      id: "l2",
      slug: "pipes",
      title: "Pipes",
      visibility: "private",
      sourceType: "postgis_table",
      readers: [],
    },
  ],
  maps: [
    { id: "m1", slug: "walk", title: "Walk", visibility: "public", keys: 2, teams: ["Field"] },
  ],
  files: [{ id: "f1", filename: "trees.geojson", size: 2048, pending: false }],
  fileBytes: 2048,
  keys: 2,
  stays: [{ id: "l3", slug: "roads", title: "Roads", reason: "managed", teams: ["Planning"] }],
  fingerprint: "f1",
};
const OTHERS: PersonDataJson = {
  ...DATA,
  otherMaps: [
    {
      id: "m2",
      slug: "town",
      title: "Town",
      owner: { id: "u4", name: "Bob" },
      layers: [{ id: "l1", title: "Trees" }],
    },
  ],
  fingerprint: "f2",
};
const STOPPED = {
  status: 503,
  body: {
    error: "deletion_stopped",
    message: "The deletion stopped while deleting files. Delete it again in the same way to go on.",
  },
};
const DELETED = {
  body: { status: "deleted", deleted: { layers: 2, maps: 1, files: 1, fileBytes: 2048 } },
};

type Answer = { status?: number; body?: unknown };

/** The page, with what each look and each deletion answers in turn; the last one repeats. */
async function open(looks: Answer[], deletions: Answer[] = [], user = VI) {
  const deleted: string[] = [];
  const next = (list: Answer[]) => (list.length > 1 ? list.shift() : list[0]) ?? { status: 500 };
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string, init?: RequestInit) => {
      let answer: Answer = { status: 404 };
      if (init?.method === "DELETE") {
        deleted.push(input);
        answer = next(deletions);
      } else if (input === "/api/users") answer = { body: { users: [user] } };
      else if (input === "/api/teams") answer = { body: { teams: [] } };
      else if (input === "/api/users/u3/data") answer = next(looks);
      const status = answer.status ?? 200;
      return new Response(status === 204 ? null : JSON.stringify(answer.body ?? {}), { status });
    }),
  );
  renderAt(
    "/access/users",
    <CurrentUserProvider user={ADMIN}>
      <UsersPage />
    </CurrentUserProvider>,
  );
  await userEvent.click(await screen.findByRole("button", { name: "Actions for Vi" }));
  await userEvent.click(await screen.findByRole("menuitem", { name: "Delete" }));
  const dialog = within(await screen.findByRole("dialog", { name: "Delete Vi?" }));
  return { dialog, deleted };
}

const look = (data: PersonDataJson): Answer => ({ body: { data } });
const OPTION = "Also delete their personal team’s data and their maps";

describe("DeleteUserDialog (D-197)", () => {
  it("deletes the account alone by default, and says that the team stays", async () => {
    const { dialog, deleted } = await open(
      [look(DATA)],
      [{ body: { status: "deleted", deleted: {} } }],
    );
    expect(await dialog.findByRole("checkbox", { name: OPTION })).not.toBeChecked();
    expect(dialog.getByText(/Their personal team Personal Vi stays/)).toBeInTheDocument();
    expect(dialog.queryByText("Trees")).toBeNull();
    await userEvent.click(dialog.getByRole("button", { name: "Delete user" }));
    expect(await screen.findByText("Vi was deleted.")).toBeInTheDocument();
    expect(deleted).toEqual(["/api/users/u3"]);
  });

  it("offers nothing when there is nothing", async () => {
    const { dialog } = await open([look(NOTHING)]);
    await waitFor(() => expect(dialog.getByRole("button", { name: "Delete user" })).toBeEnabled());
    expect(dialog.queryByRole("checkbox")).toBeNull();
    expect(dialog.queryByText(/personal team/)).toBeNull();
  });

  it("shows what goes and what stays, and sends what was shown", async () => {
    const { dialog, deleted } = await open([look(DATA)], [DELETED]);
    await userEvent.click(await dialog.findByRole("checkbox", { name: OPTION }));
    const list = (name: string) => dialog.getByRole("list", { name });
    expect(list("2 layers to delete")).toHaveTextContent("Trees, public, also read by Field");
    expect(list("2 layers to delete")).toHaveTextContent("Pipes (its table stays in the database)");
    expect(list("1 map to delete")).toHaveTextContent(
      "Walk, public, 2 map keys, shared with Field",
    );
    expect(dialog.getByText(/Public addresses stop working/)).toHaveTextContent(
      /Map keys stop working/,
    );
    expect(list("1 uploaded file to delete (2 KB)")).toHaveTextContent("trees.geojson");
    expect(list("Also deleted")).toHaveTextContent("2 personal keys");
    expect(list("1 layer that stays")).toHaveTextContent("Roads: also managed by Planning");
    expect(dialog.getByText(/1 other person is in Personal Vi/)).toBeInTheDocument();
    await userEvent.click(dialog.getByRole("button", { name: "Delete user and data" }));
    expect(
      await screen.findByText("Vi was deleted, with 2 layers, 1 map and 1 file."),
    ).toBeInTheDocument();
    expect(deleted).toEqual(["/api/users/u3?data=true&fingerprint=f1"]);
  });

  it("asks separately when other people's maps lose layers", async () => {
    const { dialog, deleted } = await open([look(OTHERS)], [DELETED]);
    await userEvent.click(await dialog.findByRole("checkbox", { name: OPTION }));
    expect(
      dialog.getByRole("list", { name: "1 map of other people loses layers" }),
    ).toHaveTextContent("Town (Bob): Trees");
    const button = dialog.getByRole("button", { name: "Delete user and data" });
    expect(button).toBeDisabled();
    await userEvent.click(dialog.getByRole("checkbox", { name: "These maps may lose the layers" }));
    await userEvent.click(button);
    await screen.findByText(/^Vi was deleted, with/);
    expect(deleted).toEqual(["/api/users/u3?data=true&fingerprint=f2&othersMaps=true"]);
  });

  it("goes on by itself while the server has more to do", async () => {
    const unfinished = {
      status: 202,
      body: { status: "unfinished", left: { layers: 1, maps: 0, files: 1 } },
    };
    const { dialog, deleted } = await open([look(DATA)], [unfinished, unfinished, DELETED]);
    await userEvent.click(await dialog.findByRole("checkbox", { name: OPTION }));
    await userEvent.click(dialog.getByRole("button", { name: "Delete user and data" }));
    await screen.findByText(/^Vi was deleted, with/);
    expect(deleted).toHaveLength(3);
    const first = "/api/users/u3?data=true&fingerprint=f1";
    expect(deleted).toEqual([first, `${first}&continue=true`, `${first}&continue=true`]);
  });

  it("does not begin again when an admin enabled the user meanwhile", async () => {
    const unfinished = {
      status: 202,
      body: { status: "unfinished", left: { layers: 1, maps: 0, files: 1 } },
    };
    const ended = { status: 409, body: { error: "deletion_ended", message: "x" } };
    const { dialog, deleted } = await open([look(DATA)], [unfinished, ended]);
    await userEvent.click(await dialog.findByRole("checkbox", { name: OPTION }));
    await userEvent.click(dialog.getByRole("button", { name: "Delete user and data" }));
    expect(await dialog.findByRole("alert")).toHaveTextContent("The deletion was ended");
    expect(await dialog.findByRole("checkbox", { name: OPTION })).not.toBeChecked();
    expect(deleted).toHaveLength(2);
  });

  it("shows what changed, and takes the confirmation back", async () => {
    const changed = { status: 409, body: { error: "data_changed", message: "x", started: false } };
    const { dialog, deleted } = await open(
      [look(OTHERS), look({ ...OTHERS, fingerprint: "f3" })],
      [changed, DELETED],
    );
    await userEvent.click(await dialog.findByRole("checkbox", { name: OPTION }));
    await userEvent.click(dialog.getByRole("checkbox", { name: "These maps may lose the layers" }));
    await userEvent.click(dialog.getByRole("button", { name: "Delete user and data" }));
    expect(await dialog.findByRole("alert")).toHaveTextContent("Their data changed meanwhile.");
    const again = await dialog.findByRole("checkbox", { name: "These maps may lose the layers" });
    expect(again).not.toBeChecked();
    await userEvent.click(again);
    await userEvent.click(dialog.getByRole("button", { name: "Delete user and data" }));
    await screen.findByText(/^Vi was deleted, with/);
    expect(deleted.at(-1)).toContain("fingerprint=f3");
  });

  it("says when it stopped halfway, and goes on from there", async () => {
    const { dialog, deleted } = await open(
      [look(DATA), look({ ...DATA, started: true, maps: [], fingerprint: "f4" })],
      [STOPPED, DELETED],
    );
    await userEvent.click(await dialog.findByRole("checkbox", { name: OPTION }));
    await userEvent.click(dialog.getByRole("button", { name: "Delete user and data" }));
    expect(await dialog.findByText("This deletion is not finished")).toBeInTheDocument();
    expect(dialog.getByRole("alert")).toHaveTextContent("stopped while deleting files");
    expect(dialog.queryByRole("button", { name: "Disable instead" })).toBeNull();
    await userEvent.click(dialog.getByRole("button", { name: "Delete user and data" }));
    await screen.findByText(/^Vi was deleted, with/);
    expect(deleted).toHaveLength(2);
  });

  it("starts with the data when a deletion had begun before", async () => {
    const { dialog } = await open([look({ ...DATA, started: true })], [], {
      ...VI,
      status: "disabled",
      deletionStarted: true,
    });
    expect(await dialog.findByRole("checkbox", { name: OPTION })).toBeChecked();
    expect(screen.getByText("Deletion not finished")).toBeInTheDocument();
  });

  it("still deletes the account alone when the data can't be looked up", async () => {
    const { dialog, deleted } = await open(
      [{ status: 503, body: { error: "unavailable", message: "Not now." } }],
      [{ body: { status: "deleted", deleted: {} } }],
    );
    expect(await dialog.findByRole("alert")).toHaveTextContent("Not now.");
    await userEvent.click(dialog.getByRole("button", { name: "Delete user" }));
    expect(await screen.findByText("Vi was deleted.")).toBeInTheDocument();
    expect(deleted).toEqual(["/api/users/u3"]);
  });
});
