import { describe, expect, it } from "vitest";
import type { FieldView } from "./format.ts";
import { MAX_ROWS, popupContent, popupHeading } from "./popup.ts";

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
