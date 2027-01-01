import { afterEach, describe, expect, it } from "vitest";
import { fieldsIn, fillText } from "./fillText.ts";
import type { FieldView } from "./format.ts";
import { renderMarkdown } from "./markdownNodes.ts";

const FIELDS: FieldView[] = [{ name: "area", kind: "number", format: { decimals: 1 } }];
const fill = (text: string, properties: Record<string, unknown>) =>
  fillText(text, properties, FIELDS, true);
/** As the popup shows it. */
function draw(text: string, properties: Record<string, unknown>): HTMLElement {
  const element = document.createElement("div");
  const nodes = renderMarkdown(fill(text, properties), { linksHere: true });
  if (nodes) element.append(nodes);
  document.body.append(element);
  return element;
}
afterEach(() => document.body.replaceChildren());

describe("an author's text with a feature's values (D-206)", () => {
  it("puts them in, as the layer's settings show them", () => {
    expect(fillText("{name}: {area} ha{gone}", { name: "Oak", area: 1.25 }, FIELDS, false)).toMatch(
      /^Oak: 1\.[23] ha$/,
    );
    expect(fieldsIn("{a} {b} {a} {}")).toEqual(["a", "b"]);
  });

  it("shows a value's marks and HTML as they are", () => {
    const value = "**x** <img src=x onerror=alert(1)> [a](javascript:alert(1)) `b` # c";
    const shown = draw("**{name}**", { name: value });
    expect(shown.textContent?.trim()).toBe(value);
    expect(shown.querySelectorAll("a, img, code, h1")).toHaveLength(0);
    expect(shown.querySelectorAll("strong")).toHaveLength(1);
  });

  it("leads only to addresses that can't run code", () => {
    const link = (properties: Record<string, unknown>, text = "[more]({url})") =>
      draw(text, properties).querySelector("a")?.getAttribute("href") ?? null;
    expect(link({ url: "https://example.org/a b?c=(1)" })).toBe(
      "https://example.org/a%20b?c=%281%29",
    );
    expect(link({ url: "javascript:alert(1)" })).toBeNull();
    // On this site only where the author says so.
    for (const url of ["/api/me", " /m/other", "#filter=%7B%7D"]) expect(link({ url })).toBeNull();
    expect(link({ id: 7 }, "[more](/m/other?id={id})")).toBe("/m/other?id=7");
    // Not an address: with what follows it, it can't be one the author meant.
    expect(link({ url: "https://a.org) [x](javascript:alert(1)" }) ?? "").not.toMatch(/^java/);
    expect(document.querySelectorAll("a[href^=java]")).toHaveLength(0);
    document.body.replaceChildren();
    const part = "[more](https://example.org/{id}?q=1)";
    expect(link({ id: "../a?b#c)" }, part)).toBe("https://example.org/..%2Fa%3Fb%23c%29?q=1");
    // A value at the start of an address can't be its scheme.
    expect(link({ id: "javascript:alert(1)//" }, "[more]({id}/x)")).toBeNull();
  });

  it("takes nothing from the prototype", () => {
    expect(fill("{constructor}{__proto__}", {})).toBe("");
  });
});
