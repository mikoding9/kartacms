import { afterEach, describe, expect, it, vi } from "vitest";
import { createFakeXhr, type FakeXhrReply, type FakeXhrRequest } from "../test/fakeXhr.ts";
import { type StubRoutes, stubFetch } from "../test/utils.tsx";
import { createSendQueue, type Target } from "./sendQueue.ts";
import { attachment, photoFile } from "./testing.ts";

afterEach(() => vi.unstubAllGlobals());

const TARGET: Target = { id: 7, data: "d1" };
const CREATE = "POST /api/layers/l1/items/7/attachments";

function setup(
  respond: (request: FakeXhrRequest) => FakeXhrReply = () => ({}),
  routes: StubRoutes = {},
) {
  let made = 0;
  const duringCreate = { run: () => {} };
  const all: StubRoutes = {
    [CREATE]: () => {
      made += 1;
      duringCreate.run();
      return {
        status: 201,
        body: {
          attachment: attachment(`a${made}`, { status: "pending" }),
          upload: {
            url: `https://s3.test/a${made}`,
            headers: { "Content-Type": "image/jpeg" },
            expiresAt: "2026-12-24T11:00:00Z",
          },
        },
      };
    },
  };
  for (let n = 1; n <= 9; n++) {
    all[`POST /api/layers/l1/attachments/a${n}/complete`] = {
      body: { attachment: attachment(`a${n}`, { status: "processing" }) },
    };
    all[`DELETE /api/layers/l1/attachments/a${n}`] = { status: 204 };
  }
  const stub = stubFetch({ ...all, ...routes });
  const xhr = createFakeXhr(respond);
  const onSent = vi.fn();
  const queue = createSendQueue({ layerId: "l1", onSent, createXhr: xhr.createXhr });
  const add = (...names: string[]) =>
    queue.add(
      TARGET,
      names.map((name) => ({ file: photoFile(name), problem: null })),
    );
  const called = (method: string, end: string) =>
    stub.calls.filter((call) => call.method === method && call.path.endsWith(end));
  return { ...stub, queue, xhr, onSent, add, called, duringCreate };
}

const settled = (queue: ReturnType<typeof setup>["queue"]) =>
  vi.waitFor(() =>
    expect(queue.items().every((item) => item.status === "failed" || item.status === "held")).toBe(
      true,
    ),
  );

describe("the queue of files being sent", () => {
  it("records, sends and completes each file, in the order chosen", async () => {
    const { queue, add, xhr, onSent, called } = setup();
    add("1.jpg", "2.jpg");
    await vi.waitFor(() => expect(queue.items()).toEqual([]));
    expect(called("POST", "/items/7/attachments").map((call) => call.body)).toEqual([
      { data: "d1", filename: "1.jpg", size: 10, contentType: "image/jpeg" },
      { data: "d1", filename: "2.jpg", size: 10, contentType: "image/jpeg" },
    ]);
    expect(xhr.requests[0]).toMatchObject({
      method: "PUT",
      url: "https://s3.test/a1",
      headers: { "Content-Type": "image/jpeg" },
    });
    expect(onSent.mock.calls.map(([target, item]) => [target, item.id])).toEqual([
      [TARGET, "a1"],
      [TARGET, "a2"],
    ]);
    expect(called("DELETE", "")).toEqual([]);
  });

  it("sends at most three at once", async () => {
    const { queue, add, xhr } = setup(() => ({ hang: true }));
    add("1.jpg", "2.jpg", "3.jpg", "4.jpg");
    await vi.waitFor(() => expect(xhr.requests).toHaveLength(3));
    expect(queue.items().map((item) => item.status)).toEqual([
      "sending",
      "sending",
      "sending",
      "waiting",
    ]);
    queue.cancel(queue.items()[0]?.key ?? "");
    await vi.waitFor(() => expect(xhr.requests).toHaveLength(4));
  });

  it("cancel stops the request and deletes the record", async () => {
    const { queue, add, xhr, called, onSent } = setup(() => ({ hang: true }));
    add("1.jpg");
    await vi.waitFor(() => expect(xhr.requests).toHaveLength(1));
    queue.cancelAll();
    expect(queue.items()).toEqual([]);
    await vi.waitFor(() => expect(called("DELETE", "/attachments/a1")).toHaveLength(1));
    expect(xhr.requests[0]?.aborted).toBe(true);
    expect(called("DELETE", "/a1")[0]?.url).toContain("forGood=true");
    expect(onSent).not.toHaveBeenCalled();
  });

  it("cancelled while it is being recorded: deletes the record and sends nothing", async () => {
    const { queue, add, xhr, called, duringCreate } = setup();
    duringCreate.run = () => queue.cancelAll();
    add("1.jpg");
    await vi.waitFor(() => expect(called("DELETE", "/attachments/a1")).toHaveLength(1));
    expect(xhr.requests).toEqual([]);
  });

  it("starts again from the beginning when sending failed", async () => {
    let tries = 0;
    const { queue, add, called } = setup(() => {
      tries += 1;
      return tries === 1 ? { network: true } : {};
    });
    add("1.jpg");
    await settled(queue);
    const [failed] = queue.items();
    expect(failed).toMatchObject({ status: "failed", canRetry: true, attachmentId: null });
    expect(failed?.error).toMatch(/^The file could not be sent/);
    expect(called("DELETE", "/attachments/a1")).toHaveLength(1);
    queue.retry(failed?.key ?? "");
    await vi.waitFor(() => expect(queue.items()).toEqual([]));
    expect(called("POST", "/a2/complete")).toHaveLength(1);
  });

  it("only completes again when the file had arrived and the connection failed", async () => {
    let tries = 0;
    const { queue, add, xhr, called } = setup(undefined, {
      "POST /api/layers/l1/attachments/a1/complete": () => {
        tries += 1;
        return tries === 1
          ? "network"
          : { body: { attachment: attachment("a1", { status: "processing" }) } };
      },
    });
    add("1.jpg");
    await settled(queue);
    expect(queue.items()[0]).toMatchObject({ status: "failed", attachmentId: "a1" });
    queue.retry(queue.items()[0]?.key ?? "");
    await vi.waitFor(() => expect(queue.items()).toEqual([]));
    expect(xhr.requests).toHaveLength(1);
    expect(called("DELETE", "")).toEqual([]);
  });

  it("doesn't offer to try again what the server will always refuse, and tells a replace", async () => {
    const refusals = [
      { status: 415, body: { error: "unsupported_format", message: "Only photos." } },
      { status: 409, body: { error: "data_replaced", message: "Replaced." } },
      { status: 409, body: { error: "replace_active", message: "Being replaced." } },
    ];
    const { queue, add } = setup(undefined, { [CREATE]: () => refusals.shift() ?? "network" });
    add("1.jpg", "2.jpg", "3.jpg");
    await settled(queue);
    expect(queue.items().map((i) => [i.error, i.canRetry, i.dataChanged])).toEqual([
      ["Only photos.", false, null],
      ["Replaced.", false, "replaced"],
      ["Being replaced.", true, "replacing"],
    ]);
  });

  it("holds the files of a new feature until it is saved", async () => {
    const { queue, calls, onSent } = setup();
    queue.add(null, [
      { file: photoFile("1.jpg"), problem: null },
      { file: photoFile("a.heic"), problem: "Save it as JPEG." },
    ]);
    expect(queue.items().map((item) => item.status)).toEqual(["held", "failed"]);
    expect(calls).toEqual([]);
    queue.release(TARGET);
    await vi.waitFor(() => expect(onSent).toHaveBeenCalledOnce());
    expect(queue.items()).toEqual([]);
  });
});
