import { fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { stubDialog } from "../test/dialog.ts";
import { openLightbox } from "./lightbox.ts";
import type { Attachment } from "./types.ts";

stubDialog();

const photo = (id: string, over: Partial<Attachment> = {}): Attachment => ({
  id,
  kind: "image",
  status: "ready",
  filename: null,
  caption: null,
  size: 1000,
  width: 10,
  height: 10,
  small: `https://files.example/${id}-small`,
  large: `https://files.example/${id}-large`,
  file: null,
  error: null,
  createdAt: "2026-12-24T00:00:00Z",
  ...over,
});
const photos = [photo("a", { caption: "<b>Oak</b>" }), photo("b"), photo("c")];

// jsdom loads no pictures: the tests say when one is there or has failed.
const RealImage = document.createElement.bind(document);
let images: HTMLImageElement[] = [];
beforeEach(() => {
  images = [];
  vi.spyOn(document, "createElement").mockImplementation(((tag: string) => {
    const node = RealImage(tag);
    if (tag === "img") images.push(node as HTMLImageElement);
    return node;
  }) as typeof document.createElement);
});

let close: (() => void) | undefined;
afterEach(() => {
  close?.();
  document.body.replaceChildren();
  vi.restoreAllMocks();
});

const refresh = vi.fn(async (): Promise<Attachment[]> => photos);
beforeEach(() => refresh.mockReset().mockImplementation(async () => photos));

const open = (over: Partial<Parameters<typeof openLightbox>[0]> = {}) => {
  close = openLightbox({ photos, index: 0, refresh, ...over });
  return document.querySelector("dialog") as HTMLDialogElement;
};
const last = () => images.at(-1) as HTMLImageElement;

describe("openLightbox", () => {
  it("shows the photo with its caption as text, and loads no neighbours", () => {
    const dialog = open();
    expect(screen.getByRole("status", { name: "Loading the photo" })).toBeInTheDocument();
    expect(images).toHaveLength(1);
    fireEvent.load(last());
    expect(screen.getByRole("img", { name: "<b>Oak</b>" })).toHaveAttribute(
      "src",
      "https://files.example/a-large",
    );
    expect(dialog.querySelector("b")).toBeNull();
    expect(screen.getByText("1 of 3")).toBeInTheDocument();
    expect(refresh).not.toHaveBeenCalled();
  });

  it("goes on with buttons and arrow keys, round at the ends, and drops late pictures", () => {
    const dialog = open();
    const first = last();
    fireEvent.click(screen.getByRole("button", { name: "Next photo" }));
    fireEvent.load(first);
    expect(screen.queryByRole("img")).toBeNull();
    fireEvent.load(last());
    expect(screen.getByRole("img", { name: "Photo 2 of 3" })).toBeInTheDocument();
    fireEvent.keyDown(dialog, { key: "ArrowLeft" });
    fireEvent.keyDown(dialog, { key: "ArrowLeft" });
    expect(screen.getByText("3 of 3")).toBeInTheDocument();
    fireEvent.keyDown(dialog, { key: "ArrowRight" });
    expect(screen.getByText("1 of 3")).toBeInTheDocument();
  });

  it("keeps its keys from the page behind", () => {
    const behind = vi.fn();
    document.addEventListener("keydown", behind);
    fireEvent.keyDown(open(), { key: "Escape" });
    document.removeEventListener("keydown", behind);
    expect(behind).not.toHaveBeenCalled();
  });

  it("closes beside the picture, not on it, and gives the focus back", () => {
    const opener = document.createElement("button");
    document.body.append(opener);
    const dialog = open({ returnFocus: opener });
    expect(screen.getByRole("button", { name: "Close" })).toHaveFocus();
    fireEvent.load(last());
    fireEvent.click(screen.getByRole("img"));
    expect(dialog.isConnected).toBe(true);
    fireEvent.click(dialog.querySelector(".karta-lightbox-stage") as HTMLElement);
    expect(dialog.isConnected).toBe(false);
    expect(opener).toHaveFocus();
  });

  it("closes when the browser closes the dialog (Escape)", () => {
    const dialog = open();
    dialog.close();
    expect(dialog.isConnected).toBe(false);
  });

  it("asks for new addresses first when the list is old", async () => {
    refresh.mockResolvedValue([photo("a", { large: "https://files.example/new" })]);
    open({ loadedAt: Date.now() - 5 * 60_000 });
    expect(images).toHaveLength(0);
    await waitFor(() => expect(images).toHaveLength(1));
    expect(last().src).toBe("https://files.example/new");
  });

  it("says when a photo can't be loaded, and tries again with new addresses", async () => {
    open();
    fireEvent.error(last());
    expect(screen.getByRole("alert")).toHaveTextContent("The photo could not be loaded.");
    refresh.mockRejectedValueOnce(new Error("offline"));
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByRole("alert")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(images).toHaveLength(2));
    fireEvent.load(last());
    expect(screen.getByRole("img")).toBeInTheDocument();
  });

  it("says when the photo was removed meanwhile, and goes on from its place", async () => {
    refresh.mockResolvedValue([photo("a"), photo("c")]);
    open({ index: 1, loadedAt: 0 });
    expect(await screen.findByRole("alert")).toHaveTextContent("no longer available");
    fireEvent.click(screen.getByRole("button", { name: "Next photo" }));
    expect(last().src).toBe("https://files.example/c-large");
  });

  it("changes nothing when an answer comes after closing", async () => {
    let answer: (list: Attachment[]) => void = () => {};
    refresh.mockReturnValue(
      new Promise((resolve) => {
        answer = resolve;
      }),
    );
    open({ loadedAt: 0 });
    close?.();
    answer(photos);
    await Promise.resolve();
    await Promise.resolve();
    expect(images).toHaveLength(0);
  });

  it("sets only http(s) addresses", () => {
    open({ photos: [photo("a", { large: "javascript:alert(1)", small: "data:x" })] });
    expect(images).toHaveLength(0);
    expect(screen.getByRole("alert")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Next photo" })).toBeNull();
  });
});
