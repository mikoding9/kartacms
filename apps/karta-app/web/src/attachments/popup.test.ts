import { fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { stubDialog } from "../test/dialog.ts";
import { popupAttachments } from "./popup.ts";
import { attachmentsPath, featureId, hitId, readAttachmentHint } from "./popupFeature.ts";
import type { Attachment } from "./types.ts";

stubDialog();

const item = (id: string, over: Partial<Attachment> = {}): Attachment => ({
  id,
  kind: "image",
  status: "ready",
  filename: null,
  caption: null,
  size: 1536,
  width: 10,
  height: 10,
  small: `https://files.example/${id}-small`,
  large: `https://files.example/${id}-large`,
  file: null,
  error: null,
  createdAt: "2026-12-24T00:00:00Z",
  ...over,
});
const pdf = (id: string, over: Partial<Attachment> = {}) =>
  item(id, {
    kind: "pdf",
    filename: `${id}.pdf`,
    small: null,
    large: null,
    file: `https://files.example/${id}.pdf`,
    ...over,
  });

function fakePopup() {
  const closing: (() => void)[] = [];
  return {
    on: (_type: "close", listener: () => void) => closing.push(listener),
    getLngLat: () => ({ lng: 1, lat: 2 }),
    setLngLat: vi.fn(),
    close: () => {
      for (const listener of closing) listener();
    },
  };
}

function open(load: (signal: AbortSignal) => Promise<Attachment[]>) {
  const popup = fakePopup();
  const extra = popupAttachments(load);
  const content = document.createElement("div");
  content.append(extra.element);
  document.body.append(content);
  extra.start(popup);
  return { popup, content };
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  document.body.replaceChildren();
});

describe("popupAttachments", () => {
  it("asks only once the popup is open", () => {
    const load = vi.fn(async () => []);
    popupAttachments(load);
    expect(load).not.toHaveBeenCalled();
  });

  it("shows three pictures, the last with how many more, and the files", async () => {
    const list = [
      item("a", { caption: "Oak <i>" }),
      pdf("report"),
      ...["b", "c", "d", "e"].map((id) => item(id)),
      item("busy", { status: "processing", small: null }),
    ];
    const { popup, content } = open(async () => list);
    expect(content.querySelector(".karta-popup-attachments-waiting")).not.toBeNull();
    await screen.findByRole("group", { name: "Photos and files" });
    expect(content.querySelector(".karta-popup-attachments-waiting")).toBeNull();
    expect(screen.getAllByRole("button").map((b) => b.getAttribute("aria-label"))).toEqual([
      "Open photo 1 of 5: Oak <i>",
      "Open photo 2 of 5",
      "Open photo 3 of 5, and 2 more",
    ]);
    expect(content.textContent).toContain("+2");
    expect(content.textContent).toContain("report.pdf (1.5 KB)");
    expect(screen.getByRole("link", { name: "report.pdf" })).toHaveAttribute(
      "href",
      "https://files.example/report.pdf",
    );
    expect(popup.setLngLat).toHaveBeenCalledWith({ lng: 1, lat: 2 });
  });

  it("opens all photos from a picture, and closes them with the popup", async () => {
    const { popup } = open(async () => ["a", "b", "c", "d"].map((id) => item(id)));
    fireEvent.click(await screen.findByRole("button", { name: "Open photo 2 of 4" }));
    expect(screen.getByText("2 of 4")).toBeInTheDocument();
    popup.close();
    expect(document.querySelector("dialog")).toBeNull();
  });

  it.each([
    ["none", async () => []],
    ["a refusal", () => Promise.reject(new Error("HTTP 429"))],
    ["another shape", async () => ({}) as Attachment[]],
    ["unknown entries", async () => [null] as unknown as Attachment[]],
  ])("goes away with %s, and places the popup again", async (_name, load) => {
    const { popup, content } = open(load);
    await waitFor(() => expect(popup.setLngLat).toHaveBeenCalledTimes(1));
    expect(content).toBeEmptyDOMElement();
  });

  it("aborts when the popup closes, and changes nothing afterwards", async () => {
    let answer: (list: Attachment[]) => void = () => {};
    let signal: AbortSignal | undefined;
    const { popup, content } = open((given) => {
      signal = given;
      return new Promise((resolve) => {
        answer = resolve;
      });
    });
    popup.close();
    expect(signal?.aborted).toBe(true);
    const before = content.innerHTML;
    answer([item("a")]);
    await new Promise((resolve) => setTimeout(resolve));
    expect(content.innerHTML).toBe(before);
    expect(popup.setLngLat).not.toHaveBeenCalled();
  });

  it("names a photo whose small picture does not load", async () => {
    const { content } = open(async () => [item("a"), item("b", { small: "javascript:x" })]);
    await screen.findByRole("group");
    fireEvent.error(content.querySelector("img") as HTMLImageElement);
    expect(content.querySelector("img")).toBeNull();
    expect(content.textContent).toBe("Photo 1Photo 2");
  });

  it("gets a new address for a file when the list is old, and says when it can't", async () => {
    const load = vi.fn(async () => [pdf("report")]);
    open(load);
    const link = await screen.findByRole("link", { name: "report.pdf" });
    const followed: string[] = [];
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (
      this: HTMLAnchorElement,
    ) {
      followed.push(this.href);
    });
    const now = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(now + 5 * 60_000);

    load.mockRejectedValueOnce(new Error("offline"));
    expect(fireEvent.click(link)).toBe(false);
    expect(await screen.findByRole("alert")).toHaveTextContent("could not be downloaded");

    load.mockResolvedValueOnce([pdf("report", { file: "https://files.example/new" })]);
    fireEvent.click(link);
    await waitFor(() => expect(followed).toEqual(["https://files.example/new"]));
    expect(screen.queryByRole("alert")).toBeNull();
  });
});

describe("the feature to ask for", () => {
  it("reads the hint of a style, and no unknown shape", () => {
    expect(readAttachmentHint({ data: "d1", idAttribute: null })).toEqual({
      data: "d1",
      idAttribute: null,
    });
    for (const value of [undefined, null, true, "d1", [], {}, { data: 1 }, { data: "" }]) {
      expect(readAttachmentHint(value)).toBeNull();
    }
    expect(readAttachmentHint({ data: "d1", idAttribute: 7 })).toBeNull();
  });

  it("takes the tile feature's own id, or the property", () => {
    const own = { data: "d", idAttribute: null };
    const code = { data: "d", idAttribute: "code" };
    expect(featureId(own, { id: 7, properties: { code: "x" } })).toBe("7");
    expect(featureId(code, { id: 7, properties: { code: "a/b" } })).toBe("a/b");
    expect(featureId(code, { id: 7, properties: {} })).toBeNull();
    expect(featureId(code, { id: 7, properties: null })).toBeNull();
    expect(featureId(null, { id: 7, properties: {} })).toBeNull();
  });

  it("asks for nothing with an id that may be another feature's", () => {
    for (const id of [undefined, null, 2 ** 53, 1.5, Number.NaN, true, "", ".", ".."]) {
      expect(hitId(id)).toBeNull();
    }
    expect(hitId(0)).toBe("0");
    expect(attachmentsPath("/pub/layers/x", "a/b?", { data: "d&1", idAttribute: null })).toBe(
      "/pub/layers/x/items/a%2Fb%3F/attachments?data=d%261",
    );
  });
});
