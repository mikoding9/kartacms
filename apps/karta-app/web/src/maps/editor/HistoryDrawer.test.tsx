import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { formatDateTime } from "../../activity/shared.tsx";
import { ApiError } from "../../api/client.ts";
import type { MapVersion } from "../../api/types.ts";
import { findToast, renderAt, type StubRoutes, stubFetch } from "../../test/utils.tsx";
import { HistoryDrawer } from "./HistoryDrawer.tsx";
import { leftOutLines } from "./versions.ts";

const PATH = "/api/maps/m1/versions";

const version = (n: number, more: Partial<MapVersion> = {}): MapVersion => ({
  id: `v${n}`,
  name: null,
  createdAt: `2026-12-${String(n).padStart(2, "0")}T10:00:00Z`,
  by: { id: "u1", name: "Ada" },
  current: false,
  ...more,
});
const when = (n: number) => formatDateTime(version(n).createdAt);
const exactly = (iso: string) =>
  new Date(iso).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "medium" });

function setup(routes: StubRoutes, props: Partial<Parameters<typeof HistoryDrawer>[0]> = {}) {
  const onRestore = vi.fn(async () => {});
  const drawer = (more = {}) => (
    <HistoryDrawer
      mapId="m1"
      revision={3}
      hasVisitors={false}
      dirty={false}
      saving={false}
      onRestore={onRestore}
      {...props}
      {...more}
    />
  );
  const stub = stubFetch(routes);
  return { ...stub, ...renderAt("/maps/m1", drawer()), onRestore };
}

const items = () =>
  within(screen.getByRole("list", { name: "Versions, newest first" })).getAllByRole("listitem");

afterEach(() => vi.unstubAllGlobals());

describe("HistoryDrawer (D-217)", () => {
  it("lists the versions with who made them, and opens one in a new tab", async () => {
    setup({
      [`GET ${PATH}`]: {
        body: {
          versions: [
            version(9, { current: true }),
            version(8, { name: "Before the move" }),
            version(7, { by: null }),
          ],
          next: null,
        },
      },
    });
    expect(screen.getByRole("status", { name: "Loading versions" })).toBeInTheDocument();
    await screen.findByRole("list", { name: "Versions, newest first" });
    const [now, named, unknown] = items() as [HTMLElement, HTMLElement, HTMLElement];
    expect(now).toHaveTextContent(when(9));
    expect(now).toHaveTextContent("Ada");
    expect(now).toHaveTextContent("Current");
    expect(within(now).queryByRole("button", { name: /Restore/ })).not.toBeInTheDocument();
    expect(named).toHaveTextContent("Before the move");
    expect(named).toHaveTextContent(when(8));
    expect(unknown).toHaveTextContent("Changed outside the editor, or by someone since deleted");
    const view = within(named).getByRole("link", { name: "View “Before the move” in a new tab" });
    expect(view).toHaveAttribute("href", "/preview/v8");
    expect(view).toHaveAttribute("target", "_blank");
    expect(screen.queryByRole("button", { name: "Load more" })).not.toBeInTheDocument();
  });

  it("loads more, and moves the focus to the first version that came", async () => {
    const { calls } = setup({
      [`GET ${PATH}`]: ({ url }) => ({
        body: url.includes("cursor=c%2F2")
          ? { versions: [version(7), version(6)], next: null }
          : { versions: [version(9), version(8)], next: "c/2" },
      }),
    });
    await userEvent.click(await screen.findByRole("button", { name: "Load more" }));
    await waitFor(() => expect(items()).toHaveLength(4));
    await waitFor(() => expect(items()[2]).toHaveFocus());
    expect(screen.queryByRole("button", { name: "Load more" })).not.toBeInTheDocument();
    expect(calls.at(-1)?.url).toBe(`${PATH}?cursor=c%2F2`);
  });

  it("says when there are none, and when they can't be loaded", async () => {
    const { unmount } = setup({ [`GET ${PATH}`]: { body: { versions: [], next: null } } });
    expect(await screen.findByText(/No versions yet/)).toBeInTheDocument();
    unmount();
    setup({
      [`GET ${PATH}`]: { status: 403, body: { error: "map_not_editable", message: "x" } },
    });
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("The versions could not be loaded");
    expect(alert).toHaveTextContent("You can't change this map any more.");
  });

  it("names a version, and takes the name away again", async () => {
    const { calls } = setup({
      [`GET ${PATH}`]: { body: { versions: [version(8)], next: null } },
      [`PATCH ${PATH}/v8`]: ({ body }) => ({
        body: { version: version(8, { name: (body as { name: string | null }).name }) },
      }),
    });
    await userEvent.click(
      await screen.findByRole("button", { name: `Name the version of ${when(8)}` }),
    );
    let dialog = await screen.findByRole("dialog", { name: "Name this version" });
    const submit = () => within(dialog).getByRole("button", { name: "Save name" });
    expect(submit()).toBeDisabled();
    await waitFor(() => expect(within(dialog).getByLabelText("Name")).toHaveFocus());
    await userEvent.type(within(dialog).getByLabelText("Name"), "  Launch {Enter}");
    await findToast("The version is named, and is kept.");
    expect(calls.at(-1)).toMatchObject({ method: "PATCH", body: { name: "Launch" } });
    expect(items()[0]).toHaveTextContent("Launch");

    const rename = await screen.findByRole("button", { name: "Rename “Launch”" });
    await waitFor(() => expect(rename).toHaveFocus());
    await userEvent.click(rename);
    dialog = await screen.findByRole("dialog", { name: "Name this version" });
    await userEvent.clear(within(dialog).getByLabelText("Name"));
    await userEvent.click(submit());
    await findToast("The name was removed.");
    expect(calls.at(-1)?.body).toEqual({ name: null });
    expect(items()[0]).toHaveTextContent(when(8));
  });

  it("deletes a version after saying that it is for good and that the map stays", async () => {
    const { calls } = setup({
      [`GET ${PATH}`]: {
        body: {
          versions: [version(9, { current: true }), version(8, { name: "Oops" }), version(7)],
          next: null,
        },
      },
      [`DELETE ${PATH}/v8`]: { status: 204 },
    });
    await screen.findByRole("list", { name: "Versions, newest first" });
    const [now] = items() as [HTMLElement];
    expect(within(now).queryByRole("button", { name: /^Delete/ })).not.toBeInTheDocument();
    const button = screen.getByRole("button", { name: "Delete this version: “Oops”" });
    expect(button).toHaveTextContent("Delete this version");
    await userEvent.click(button);
    let dialog = await screen.findByRole("alertdialog", { name: "Delete this version?" });
    expect(dialog).toHaveTextContent(
      `This deletes “Oops”, saved on ${exactly(version(8).createdAt)}, for good. It can't be undone.`,
    );
    expect(dialog).toHaveTextContent("The map itself stays as it is.");
    expect(dialog).toHaveTextContent(
      "A picture that only this version uses is deleted a day later.",
    );
    await userEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument());
    expect(button).toHaveFocus();
    expect(calls.some((call) => call.method === "DELETE")).toBe(false);

    await userEvent.click(button);
    dialog = await screen.findByRole("alertdialog", { name: "Delete this version?" });
    await userEvent.click(within(dialog).getByRole("button", { name: "Delete version" }));
    await findToast("The version was deleted.");
    expect(calls.at(-1)).toMatchObject({ method: "DELETE" });
    await waitFor(() => expect(items()).toHaveLength(2));
    expect(screen.queryByText("Oops")).not.toBeInTheDocument();
    // On to the version that took its place.
    await waitFor(() => expect(within(items()[1] as HTMLElement).getByRole("link")).toHaveFocus());
  });

  it("tells versions of one minute apart by their seconds, in the list and before a delete", async () => {
    const [a, b] = ["2026-12-08T10:00:05Z", "2026-12-08T10:00:41Z"] as const;
    expect(formatDateTime(a)).toBe(formatDateTime(b));
    setup({
      [`GET ${PATH}`]: {
        body: {
          versions: [
            version(9),
            version(8, { createdAt: b }),
            version(8, { id: "v8a", createdAt: a }),
          ],
          next: null,
        },
      },
    });
    await screen.findByRole("list", { name: "Versions, newest first" });
    const [alone, later, earlier] = items() as [HTMLElement, HTMLElement, HTMLElement];
    // Only where it is needed: the others stay as short as before.
    expect(alone).toHaveTextContent(when(9));
    expect(alone).not.toHaveTextContent(exactly(version(9).createdAt));
    expect(later).toHaveTextContent(exactly(b));
    expect(earlier).toHaveTextContent(exactly(a));
    expect(exactly(a)).not.toBe(exactly(b));
    await userEvent.click(
      within(earlier).getByRole("button", {
        name: `Delete this version: the version of ${exactly(a)}`,
      }),
    );
    const dialog = await screen.findByRole("alertdialog", { name: "Delete this version?" });
    expect(dialog).toHaveTextContent(`This deletes the version of ${exactly(a)} for good.`);
  });

  it("names each button of a row with the words it shows, first", async () => {
    setup({
      [`GET ${PATH}`]: {
        body: {
          versions: [
            version(8, { name: "Oops" }),
            version(7),
            version(6, { createdAt: "2026-12-06T10:00:05Z" }),
            version(6, { id: "v6a", createdAt: "2026-12-06T10:00:41Z" }),
          ],
          next: null,
        },
      },
    });
    await screen.findByRole("list", { name: "Versions, newest first" });
    for (const row of items()) {
      const controls = [...within(row).getAllByRole("button"), within(row).getByRole("link")];
      expect(controls).toHaveLength(4);
      for (const control of controls) {
        const shown = control.textContent ?? "";
        expect(shown).not.toBe("");
        expect(control.getAttribute("aria-label")?.startsWith(shown)).toBe(true);
      }
    }
  });

  it("keeps the dialog open with the reason when a delete is refused", async () => {
    setup({
      [`GET ${PATH}`]: { body: { versions: [version(8)], next: null } },
      [`DELETE ${PATH}/v8`]: { status: 409, body: { error: "version_current", message: "x" } },
    });
    await userEvent.click(await screen.findByRole("button", { name: /^Delete/ }));
    const dialog = await screen.findByRole("alertdialog", { name: "Delete this version?" });
    await userEvent.click(within(dialog).getByRole("button", { name: "Delete version" }));
    expect(await within(dialog).findByRole("alert")).toHaveTextContent(
      "This version is the map as it is now, so it can't be deleted. Change the map and save it first.",
    );
    expect(screen.getAllByRole("listitem", { hidden: true })).toHaveLength(1);
  });

  it("says before a restore what it does", async () => {
    const { onRestore } = setup(
      { [`GET ${PATH}`]: { body: { versions: [version(8)], next: null } } },
      { hasVisitors: true, dirty: true },
    );
    const button = await screen.findByRole("button", { name: /^Restore/ });
    await userEvent.click(button);
    const dialog = await screen.findByRole("alertdialog", { name: "Restore this version?" });
    expect(dialog).toHaveTextContent(`This saves the map as it was on ${when(8)}.`);
    expect(dialog).toHaveTextContent("Sharing and the address stay as they are.");
    expect(dialog).toHaveTextContent("Visitors see it at once.");
    expect(dialog).toHaveTextContent("Undo brings your unsaved changes back.");
    expect(dialog).not.toHaveTextContent("The picture you chose");
    await userEvent.click(within(dialog).getByRole("button", { name: "Restore" }));
    expect(onRestore).toHaveBeenCalledWith(version(8));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument());
    expect(button).toHaveFocus();
  });

  it("says before a restore that the chosen picture goes (D-230)", async () => {
    setup(
      { [`GET ${PATH}`]: { body: { versions: [version(8)], next: null } } },
      { chosenPicture: true },
    );
    await userEvent.click(await screen.findByRole("button", { name: /^Restore/ }));
    const dialog = await screen.findByRole("alertdialog", { name: "Restore this version?" });
    expect(dialog).toHaveTextContent(
      "The picture you chose for this map is removed, because it may show what the earlier version did not have. Choose it again afterwards.",
    );
  });

  it("keeps the dialog open with the reason when a restore is refused", async () => {
    const onRestore = vi.fn(async () => {
      throw new ApiError(422, "version_unreadable", "x");
    });
    setup({ [`GET ${PATH}`]: { body: { versions: [version(8)], next: null } } }, { onRestore });
    await userEvent.click(await screen.findByRole("button", { name: /^Restore/ }));
    const dialog = await screen.findByRole("alertdialog", { name: "Restore this version?" });
    expect(dialog).not.toHaveTextContent("Visitors");
    expect(dialog).not.toHaveTextContent("Undo");
    await userEvent.click(within(dialog).getByRole("button", { name: "Restore" }));
    expect(await within(dialog).findByRole("alert")).toHaveTextContent(
      /can't read the design of its page, so it can't be restored\. The map stays as it is\./,
    );
  });

  it("asks before a restore shows private layers to visitors, again when there are more", async () => {
    const roads = { id: "l-roads", title: "Roads" };
    const lakes = { id: "l-lakes", title: "Lakes" };
    const refuse = (layers: unknown[]) =>
      new ApiError(409, "layers_would_open", "x", { error: "layers_would_open", layers });
    const onRestore = vi
      .fn(async (_version: MapVersion, _open?: string[]) => {})
      .mockRejectedValueOnce(refuse([roads]))
      .mockRejectedValueOnce(refuse([roads, lakes]));
    setup(
      { [`GET ${PATH}`]: { body: { versions: [version(8)], next: null } } },
      { onRestore, hasVisitors: true },
    );
    const open = await screen.findByRole("button", { name: /^Restore/ });
    await userEvent.click(open);
    const dialog = await screen.findByRole("alertdialog", { name: "Restore this version?" });
    await userEvent.click(within(dialog).getByRole("button", { name: "Restore" }));
    const names = () =>
      within(within(dialog).getByRole("list", { name: "Private layers" }))
        .getAllByRole("listitem")
        .map((item) => item.textContent);
    const agree = await within(dialog).findByRole("button", { name: "Restore and show them" });
    expect(names()).toEqual(["Roads"]);
    expect(dialog).toHaveTextContent("Everyone who can open this map will see the data");
    // The question has the focus, not the button: a second Enter agrees to nothing.
    expect(agree).not.toHaveFocus();
    expect(document.activeElement).toHaveTextContent("Roads");
    await userEvent.click(agree);
    await waitFor(() => expect(names()).toEqual(["Roads", "Lakes"]));
    await userEvent.click(within(dialog).getByRole("button", { name: "Restore and show them" }));
    await waitFor(() => expect(dialog).not.toBeInTheDocument());
    expect(onRestore.mock.calls.map(([, ids]) => ids)).toEqual([
      undefined,
      ["l-roads"],
      ["l-roads", "l-lakes"],
    ]);
    // The next restore starts afresh.
    await userEvent.click(open);
    const next = await screen.findByRole("alertdialog", { name: "Restore this version?" });
    expect(within(next).getByRole("button", { name: "Restore" })).toBeInTheDocument();
    expect(within(next).queryByRole("list")).not.toBeInTheDocument();
  });
});

describe("leftOutLines", () => {
  it("says what a restore left out, and nothing when it was whole", () => {
    expect(leftOutLines({ layers: 0, styles: 0, basemap: false })).toEqual([]);
    expect(leftOutLines({ layers: 2, styles: 1, basemap: true })).toEqual([
      "2 layers were left out: they were deleted, or they can't be on this map now.",
      "1 layer has its default style: the style it had can't be used any more.",
      "The map has the default basemap: the one it had was deleted.",
    ]);
  });
});
