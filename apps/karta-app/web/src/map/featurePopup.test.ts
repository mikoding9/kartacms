import { describe, expect, it } from "vitest";
import { featurePopupContent } from "./featurePopup.ts";

describe("featurePopupContent", () => {
  it("lists properties as text, never as HTML", () => {
    const node = featurePopupContent({
      id: 42,
      properties: { name: "<img src=x onerror=alert(1)>", lanes: 2, extra: null },
    });
    expect(node.querySelector("img")).toBeNull();
    expect(node.textContent).toContain("Feature 42");
    expect(node.textContent).toContain("<img src=x onerror=alert(1)>");
    const terms = [...node.querySelectorAll("dt")].map((dt) => dt.textContent);
    expect(terms).toEqual(["name", "lanes", "extra"]);
    expect([...node.querySelectorAll("dd")].map((dd) => dd.textContent)).toEqual([
      "<img src=x onerror=alert(1)>",
      "2",
      "—",
    ]);
  });

  it("handles features without id or attributes", () => {
    const node = featurePopupContent({ properties: {} });
    expect(node.textContent).toContain("Feature");
    expect(node.textContent).toContain("No attributes");
  });
});
