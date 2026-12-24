import { fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { FieldView } from "./format.ts";
import { MAX_ROWS, popupContent, popupHeading, startPopup } from "./popup.ts";

const texts = (node: HTMLElement, selector: string) =>
  [...node.querySelectorAll(selector)].map((item) => item.textContent);

describe("popupContent", () => {
  it("lists properties as text, never as HTML, without settings", () => {
    const markup = "<img src=x onerror=alert(1)>";
    const node = popupContent({
      title: "<b>Parks</b>",
      properties: { name: markup, [markup]: 2, tags: { a: 1 } },
      fields: [],
    });
    expect(node.querySelector("img, b")).toBeNull();
    expect(texts(node, ".karta-popup-title")).toEqual(["<b>Parks</b>"]);
    expect(texts(node, "dt")).toEqual(["name", markup, "tags"]);
    expect(texts(node, "dd")).toEqual([markup, "2", '{"a":1}']);
  });

  it("applies order, labels, formats and hidden fields", () => {
    const fields: FieldView[] = [
      { name: "area", kind: "number", label: "<i>Area</i>", format: { suffix: " ha" } },
      { name: "secret", kind: "text", popup: false },
      { name: "gone", kind: "text", label: "Gone" },
      { name: "name", kind: "text", description: "As on the sign" },
    ];
    const node = popupContent({
      title: "Mauerpark",
      subtitle: "Parks",
      properties: { id: 7, name: "Mauerpark", secret: "x", area: 12.5 },
      fields,
    });
    expect(texts(node, "dt")).toEqual(["<i>Area</i>", "name", "id"]);
    expect(texts(node, "dd")).toEqual(["12.5 ha", "Mauerpark", "7"]);
    expect(node.querySelector("i")).toBeNull();
    expect(node.querySelectorAll("dt")[1]?.title).toBe("As on the sign");
    expect(texts(node, ".karta-popup-note")).toEqual(["Parks"]);
  });

  it("leaves out empty values, but not zero or false", () => {
    const node = popupContent({
      title: "Parks",
      properties: { a: null, b: undefined, c: "", d: " ", e: 0, f: false },
      fields: [],
    });
    expect(texts(node, "dt")).toEqual(["e", "f"]);
  });

  it("says when there are no attributes, not when all are hidden", () => {
    for (const properties of [null, undefined, {}, { a: null }]) {
      expect(popupContent({ title: "P", properties, fields: [] }).textContent).toContain(
        "No attributes",
      );
    }
    const fields: FieldView[] = [{ name: "a", kind: "text", popup: false }];
    expect(popupContent({ title: "P", properties: { a: 1 }, fields }).textContent).toBe("P");
  });

  it("caps the rows, counting only what it would show", () => {
    const properties = Object.fromEntries(
      Array.from({ length: MAX_ROWS + 3 }, (_, index) => [`p${index}`, index]),
    );
    const fields: FieldView[] = [{ name: "p0", kind: "number", popup: false }];
    const node = popupContent({ title: "P", properties: { ...properties, z: null }, fields });
    expect(node.querySelectorAll("dt")).toHaveLength(MAX_ROWS);
    expect(node.textContent).toContain("2 more attributes not shown");
    const one = popupContent({ title: "P", properties: { a: 1, b: 2 }, fields: [], maxRows: 1 });
    expect(one.textContent).toContain("1 more attribute not shown");
  });

  it("opens links in a new tab without handing over the page or the referrer", () => {
    const fields: FieldView[] = [
      { name: "web", kind: "text", display: "link" },
      { name: "bad", kind: "text", display: "link" },
    ];
    const node = popupContent({
      title: "P",
      properties: { web: "https://example.org/?q=<b>", bad: "javascript:alert(1)" },
      fields,
    });
    const links = node.querySelectorAll("a");
    expect(links).toHaveLength(1);
    expect(links[0]?.textContent).toBe("https://example.org/?q=<b>");
    expect(links[0]?.target).toBe("_blank");
    expect(links[0]?.rel).toBe("noopener noreferrer");
    expect(node.textContent).toContain("javascript:alert(1)");
  });

  it("loads images lazily without a referrer, and falls back to the address", () => {
    const fields: FieldView[] = [
      { name: "photo", kind: "text", label: "Photo", display: "image" },
      { name: "plain", kind: "text", display: "image" },
    ];
    const node = popupContent({
      title: "P",
      properties: { photo: "https://example.org/a.jpg", plain: "//example.org/b.jpg" },
      fields,
    });
    expect(node.querySelectorAll("img")).toHaveLength(1);
    const image = node.querySelector("img") as HTMLImageElement;
    expect(image.getAttribute("src")).toBe("https://example.org/a.jpg");
    expect(image.alt).toBe("Photo");
    expect(image.getAttribute("loading")).toBe("lazy");
    expect(image.getAttribute("referrerpolicy")).toBe("no-referrer");
    image.dispatchEvent(new Event("error"));
    expect(node.querySelector("img")).toBeNull();
    const link = node.querySelector("a");
    expect(link?.textContent).toBe("https://example.org/a.jpg");
    expect(link?.href).toBe("https://example.org/a.jpg");
  });
});

describe("popupHeading", () => {
  const fields: FieldView[] = [{ name: "area", kind: "number", format: { suffix: " ha" } }];

  it("puts the formatted value over the layer's title", () => {
    expect(popupHeading("Parks", "area", { area: 3 }, fields)).toEqual({
      title: "3 ha",
      subtitle: "Parks",
    });
  });

  it("falls back to the layer's title", () => {
    expect(popupHeading("Parks", null, { area: 3 }, fields)).toEqual({ title: "Parks" });
    for (const properties of [null, undefined, {}, { area: null }, { area: " " }]) {
      expect(popupHeading("Parks", "area", properties, fields)).toEqual({ title: "Parks" });
    }
    expect(popupHeading("Parks", "constructor", {}, fields)).toEqual({ title: "Parks" });
  });
});

describe("startPopup", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    document.body.replaceChildren();
  });

  /** jsdom has no layout: 20 px a line, one line for each 10 characters, links under each other. */
  function layOut(lines: number) {
    const shown = (node: Element) => (node.classList.contains("karta-popup-cut") ? 6 : lines);
    vi.spyOn(Element.prototype, "scrollHeight", "get").mockReturnValue(lines * 20);
    vi.spyOn(Element.prototype, "clientHeight", "get").mockImplementation(function (this: Element) {
      return Math.min(shown(this), lines) * 20;
    });
    vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (
      this: Element,
    ) {
      const links = [...document.querySelectorAll("a")];
      const at = links.indexOf(this as HTMLAnchorElement);
      return { bottom: at < 0 ? shown(this) * 20 : (at + 1) * 100 } as DOMRect;
    });
  }

  function open(properties: Record<string, unknown>, fields: FieldView[] = []) {
    const closing: (() => void)[] = [];
    const popup = {
      on: (_type: "close", listener: () => void) => closing.push(listener),
      getLngLat: () => ({ lng: 1, lat: 2 }),
      setLngLat: vi.fn(),
    };
    const content = popupContent({ title: "P", properties, fields });
    document.body.append(content);
    startPopup(content, popup);
    return { content, popup, close: () => closing.forEach((listener) => void listener()) };
  }
  const markdown: FieldView[] = [
    { name: "about", kind: "text", label: "About", display: "markdown" },
  ];

  it("cuts a long text, with a button that toggles it", () => {
    layOut(20);
    const { content, popup } = open({ about: "word ".repeat(100), short: "word" });
    const cut = content.querySelector(".karta-popup-cut");
    expect(cut?.textContent).toBe("word ".repeat(100));
    expect(popup.setLngLat).toHaveBeenCalledTimes(1);
    const button = screen.getByRole("button", { name: "Show more of about" });
    expect(button).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(button);
    expect(screen.getByRole("button", { name: "Show less of about" })).toBe(button);
    expect(button).toHaveAttribute("aria-expanded", "true");
    expect(content.querySelector(".karta-popup-cut")).toBeNull();
    expect(popup.setLngLat).toHaveBeenCalledTimes(2);
    fireEvent.click(button);
    expect(content.querySelector(".karta-popup-cut")).not.toBeNull();
  });

  it("looks again when the size changes, as when a font arrives, until it is closed", () => {
    const watched: { changed: () => void; stop: ReturnType<typeof vi.fn> }[] = [];
    vi.stubGlobal(
      "ResizeObserver",
      class {
        disconnect = vi.fn();
        constructor(changed: () => void) {
          watched.push({ changed, stop: this.disconnect });
        }
        observe() {}
      },
    );
    layOut(6);
    const { content, popup, close } = open({ about: "word ".repeat(30) });
    // Free to grow, or its size would never tell.
    expect(content.querySelector(".karta-popup-cut")).toBeNull();
    expect(screen.queryByRole("button")).toBeNull();

    vi.restoreAllMocks();
    layOut(7);
    watched[0]?.changed();
    expect(content.querySelector(".karta-popup-cut")).not.toBeNull();
    expect(screen.getByRole("button", { name: "Show more of about" })).toBeInTheDocument();
    watched[0]?.changed();
    expect(popup.setLngLat).toHaveBeenCalledTimes(1);
    close();
    expect(watched[0]?.stop).toHaveBeenCalled();
    vi.unstubAllGlobals();
  });

  it("has no button where the text fits, and leaves short ones alone", () => {
    layOut(3);
    const { content, popup } = open({ about: "word ".repeat(30), short: "word" });
    expect(screen.queryByRole("button")).toBeNull();
    expect(popup.setLngLat).not.toHaveBeenCalled();
    expect(content.querySelectorAll("dd")[1]?.outerHTML).toBe("<dd>word</dd>");
  });

  it("draws Markdown, places the popup again, and keeps what is cut off out of reach", async () => {
    layOut(20);
    const { content, popup } = open(
      { about: "[a](https://example.org/a) [b](https://example.org/b) <b>x</b>" },
      markdown,
    );
    expect(content.textContent).toContain("[a](https://example.org/a)");
    await waitFor(() => expect(content.querySelectorAll("a")).toHaveLength(2));
    expect(popup.setLngLat).toHaveBeenCalledTimes(2);
    expect(content.querySelector("b")).toBeNull();
    const [first, second] = content.querySelectorAll("a");
    expect(first).not.toHaveAttribute("inert");
    expect(second).toHaveAttribute("inert");
    fireEvent.click(screen.getByRole("button", { name: "Show more of About" }));
    expect(second).not.toHaveAttribute("inert");
  });

  it("doesn't touch a popup that is closed", async () => {
    vi.resetModules();
    const fresh = await import("./popup.ts");
    const content = fresh.popupContent({
      title: "P",
      properties: { about: "**a**" },
      fields: markdown,
    });
    fresh.startPopup(content)();
    const other = fresh.popupContent({
      title: "P",
      properties: { about: "**a**" },
      fields: markdown,
    });
    fresh.startPopup(other);
    await waitFor(() => expect(other.querySelector("strong")).not.toBeNull());
    expect(content.querySelector("strong")).toBeNull();
    expect(content.textContent).toContain("**a**");
  });

  it("heads the popup with a Markdown field's first line", () => {
    expect(popupHeading("Parks", "about", { about: "\n## The **oak**\ntext" }, markdown)).toEqual({
      title: "The oak",
      subtitle: "Parks",
    });
  });
});
