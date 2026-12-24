import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { stubDialog } from "../test/dialog.ts";
import { createFakeXhr } from "../test/fakeXhr.ts";
import { findToast, renderAt, type StubRoutes, stubFetch } from "../test/utils.tsx";
import { FeatureFiles } from "./FeatureFiles.tsx";
import { FilesEditor } from "./FilesEditor.tsx";
import { createSendQueue, type Target } from "./sendQueue.ts";
import { attachment, photoFile } from "./testing.ts";
import type { Attachment } from "./types.ts";

beforeEach(stubDialog);
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const LIST = "/api/layers/l1/items/7/attachments";
const ONE = "/api/layers/l1/attachments";
const TARGET: Target = { id: 7, data: "d1" };
const events = userEvent.setup({ applyAccept: false });

/** A server that holds `list` and answers with it; changes are the tests' own routes. */
function setup(list: Attachment[], routes: StubRoutes = {}, target: Target | null = TARGET) {
  const server = { list };
  const stub = stubFetch({
    [`GET ${LIST}`]: () => ({ body: { attachments: server.list } }),
    "GET /api/attachments/settings": { body: { maxBytes: 100, perFeature: 3 } },
    ...routes,
  });
  const xhr = createFakeXhr(() => ({ hang: true }));
  const queue = createSendQueue({ layerId: "l1", onSent: () => {}, createXhr: xhr.createXhr });
  const onReload = vi.fn();
  renderAt("/", <FilesEditor layerId="l1" target={target} queue={queue} onReload={onReload} />);
  const sent = (method: string) => stub.calls.filter((call) => call.method === method);
  return { ...stub, server, queue, onReload, sent };
}

const refusal = (error: string, message: string) => ({ status: 409, body: { error, message } });
const names = () =>
  within(screen.getByRole("list", { name: "Photos and files, in order" }))
    .getAllByRole("listitem")
    .map((row) => row.getAttribute("aria-label"));

describe("photos and files in the feature form (D-186)", () => {
  it("says what a replace does and what a PDF holds, before the first file", async () => {
    setup([]);
    expect(await screen.findByText(/JPEG, PNG, WebP or PDF, up to 100 B each/)).toBeInTheDocument();
    expect(screen.getByText(/Replacing the layer's file later removes/)).toBeInTheDocument();
    expect(screen.getByText(/A PDF is passed on as it is/)).toBeInTheDocument();
    expect(screen.getByText(/saved at once, apart from Save/)).toBeInTheDocument();
  });

  it("refuses HEIC and files over the limits before sending anything", async () => {
    const { calls, queue } = setup([attachment("a"), attachment("b")]);
    await screen.findByText(/up to 100 B/);
    await events.upload(screen.getByLabelText("Choose photos and files"), [
      photoFile("x.heic", ""),
      photoFile("big.jpg", "image/jpeg", 101),
      photoFile("ok.jpg"),
      photoFile("fourth.jpg"),
    ]);
    expect(await screen.findByText(/HEIC and AVIF photos can't be added/)).toBeInTheDocument();
    expect(screen.getByText(/it can have at most 100 B/)).toBeInTheDocument();
    const fourth = screen.getByRole("listitem", { name: "fourth.jpg" });
    expect(within(fourth).getByRole("alert")).toHaveTextContent(/at most 3 photos and files/);
    await waitFor(() =>
      expect(calls.filter((call) => call.method === "POST").map((call) => call.body)).toEqual([
        expect.objectContaining({ filename: "ok.jpg" }),
      ]),
    );
    await events.click(screen.getByRole("button", { name: "Remove x.heic" }));
    expect(screen.queryByText("x.heic")).toBeNull();
    queue.cancelAll();
  });

  it("takes dropped files, and keeps those of a new feature until it is saved", async () => {
    const { calls, queue } = setup([], {}, null);
    const section = await screen.findByRole("region", { name: "Photos and files" });
    fireEvent.drop(section, {
      dataTransfer: { types: ["Files"], files: [photoFile("new.jpg")] },
    });
    expect(await screen.findByText("Sent once the feature is saved")).toBeInTheDocument();
    expect(screen.getByText("These are sent once you have saved the feature.")).toBeInTheDocument();
    expect(queue.items()).toHaveLength(1);
    expect(calls.every((call) => call.path === "/api/attachments/settings")).toBe(true);
  });

  it("saves a caption on Enter or when the field is left, and shows a refusal beside it", async () => {
    let fail = true;
    const { server, sent } = setup([attachment("a")], {
      [`PATCH ${ONE}/a`]: ({ body }) => {
        if (fail) return refusal("attachments_off", "Attachments are turned off for this layer.");
        const saved = attachment("a", body as Partial<Attachment>);
        server.list = [saved];
        return { body: { attachment: saved } };
      },
    });
    const field = await screen.findByLabelText("Caption of a.jpg");
    await events.type(field, "Gate{Enter}");
    expect(await screen.findByText(/turned off for this layer/)).toBeInTheDocument();
    expect(field).toHaveValue("Gate");
    expect(field).toHaveAttribute("aria-invalid", "true");
    fail = false;
    await events.click(field);
    await events.tab();
    await waitFor(() => expect(sent("PATCH")).toHaveLength(2));
    expect(sent("PATCH")[1]?.body).toEqual({ caption: "Gate" });
    await waitFor(() => expect(screen.queryByText(/turned off/)).toBeNull());
    // Left again without a change: nothing to save.
    await events.click(field);
    await events.tab();
    expect(sent("PATCH")).toHaveLength(2);
  });

  it("moves files, naming every one that isn't refused", async () => {
    const list = [
      attachment("a"),
      attachment("bad", { status: "failed", kind: null, error: "Not a photo." }),
      attachment("b"),
    ];
    const { server, sent } = setup(list, {
      [`PUT ${LIST}/order`]: ({ body }) => {
        const { ids } = body as { ids: string[] };
        server.list = ids.map((id) => attachment(id));
        return { body: { attachments: server.list } };
      },
    });
    expect(await screen.findByText("Not a photo.")).toBeInTheDocument();
    await events.click(screen.getByRole("button", { name: "Move a.jpg down" }));
    await waitFor(() => expect(names()?.slice(0, 2)).toEqual(["b.jpg", "a.jpg"]));
    expect(sent("PUT")[0]?.body).toEqual({ data: "d1", ids: ["b", "a"] });
    expect(screen.getByText("a.jpg moved to position 2 of 2.")).toBeInTheDocument();
  });

  it("hides a deleted file at once, and brings it back with Undo", async () => {
    const { server } = setup([attachment("a"), attachment("b")], {
      [`DELETE ${ONE}/a`]: () => {
        server.list = [
          attachment("a", {
            deletedAt: "2026-12-24T12:00:00Z",
            deletedBy: { id: "u2", name: "Eve" },
          }),
          attachment("b"),
        ];
        return { status: 204 };
      },
      [`POST ${ONE}/a/restore`]: () => {
        server.list = [attachment("a"), attachment("b")];
        return { body: { attachment: attachment("a") } };
      },
    });
    await events.click(await screen.findByRole("button", { name: "Delete a.jpg" }));
    expect(names()).toEqual(["b.jpg"]);
    await findToast(/a.jpg was deleted/);
    await events.click(await screen.findByRole("button", { name: "Deleted (1)" }));
    expect(await screen.findByText(/Deleted by Eve/)).toBeInTheDocument();
    await events.click(screen.getByRole("button", { name: "Undo" }));
    await waitFor(() => expect(names()).toEqual(["a.jpg", "b.jpg"]));
    expect(screen.queryByText(/Deleted \(/)).toBeNull();
  });

  it("shows the file again when it could not be deleted", async () => {
    setup([attachment("a")], { [`DELETE ${ONE}/a`]: "network" });
    await events.click(await screen.findByRole("button", { name: "Delete a.jpg" }));
    await findToast("a.jpg could not be deleted");
    expect(names()).toEqual(["a.jpg"]);
  });

  it("deletes for good only after asking", async () => {
    const gone = attachment("a", { deletedAt: "2026-12-24T12:00:00Z", deletedBy: null });
    const { server, sent } = setup([gone], {
      [`DELETE ${ONE}/a`]: () => {
        server.list = [];
        return { status: 204 };
      },
    });
    await events.click(await screen.findByRole("button", { name: "Deleted (1)" }));
    await events.click(screen.getByRole("button", { name: "Delete a.jpg for good" }));
    expect(sent("DELETE")).toEqual([]);
    const dialog = await screen.findByRole("alertdialog");
    await events.click(within(dialog).getByRole("button", { name: "Delete for good" }));
    await waitFor(() => expect(screen.queryByText(/Deleted \(/)).toBeNull());
    expect(sent("DELETE")[0]?.url).toContain("forGood=true");
  });

  it("offers to load the feature again when the data was replaced", async () => {
    const { onReload } = setup([attachment("a"), attachment("b")], {
      [`PUT ${LIST}/order`]: refusal("data_replaced", "Replaced."),
    });
    await events.click(await screen.findByRole("button", { name: "Move b.jpg up" }));
    expect(await screen.findByText("The layer's data was replaced")).toBeInTheDocument();
    await events.click(screen.getByRole("button", { name: "Load the feature again" }));
    expect(onReload).toHaveBeenCalledOnce();
  });

  it("follows a file while it is processed, then stops asking, and keeps the pictures", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const { server, calls } = setup([
      attachment("a"),
      attachment("b", { status: "processing", kind: null, small: null, large: null }),
    ]);
    const asked = () => calls.filter((call) => call.path === LIST).length;
    expect(await screen.findByText("Processing 1 file.")).toBeInTheDocument();
    server.list = [attachment("a", { small: "https://s3.test/a-again" }), attachment("b")];
    await vi.advanceTimersByTimeAsync(2100);
    const opened = await screen.findByRole("button", { name: "Open b.jpg" });
    expect(opened).toBeInTheDocument();
    // A new address for the same picture doesn't load it again.
    expect(document.querySelector('img[src="https://s3.test/a-small"]')).not.toBeNull();
    const before = asked();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(asked()).toBe(before);
  });
});

describe("photos and files in the feature panel", () => {
  function panel(list: Attachment[], canEdit: boolean) {
    const stub = stubFetch({ [`GET ${LIST}`]: { body: { attachments: list } } });
    const queue = createSendQueue({ layerId: "l1", onSent: () => {} });
    const onAdd = vi.fn();
    renderAt(
      "/",
      <FeatureFiles layerId="l1" target={TARGET} queue={queue} canEdit={canEdit} onAdd={onAdd} />,
    );
    return { ...stub, onAdd };
  }

  it("shows a reader the pictures and files, large on request", async () => {
    panel(
      [
        attachment("a", { filename: null, caption: "The gate" }),
        attachment("c", { kind: "pdf", filename: "plan.pdf", small: null, large: null }),
      ],
      false,
    );
    expect(await screen.findByRole("button", { name: /Download plan.pdf/ })).toBeInTheDocument();
    const photo = screen.getByRole("button", { name: "Open The gate" });
    await events.click(photo);
    const large = screen.getByRole("dialog", { name: "Photo" });
    await events.click(within(large).getByRole("button", { name: "Close" }));
    expect(photo).toHaveFocus();
  });

  it("asks again for an address that has run out before downloading", async () => {
    const pdf = attachment("c", { kind: "pdf", filename: "p.pdf", file: "https://s3.test/p" });
    const { calls } = panel([pdf], false);
    const button = await screen.findByRole("button", { name: /Download p.pdf/ });
    const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
    await events.click(button);
    expect(click).toHaveBeenCalledOnce();
    expect(calls).toHaveLength(1);
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 5 * 60_000);
    await events.click(button);
    await waitFor(() => expect(click).toHaveBeenCalledTimes(2));
    expect(calls).toHaveLength(2);
  });

  it("shows nothing to a reader when there is nothing, and Add photos to an editor", async () => {
    const { calls } = panel([], false);
    await waitFor(() => expect(calls).toHaveLength(1));
    expect(screen.queryByRole("region", { name: "Photos and files" })).toBeNull();
    const { onAdd } = panel([], true);
    await events.click(await screen.findByRole("button", { name: "Add photos" }));
    expect(onAdd).toHaveBeenCalledOnce();
  });
});
