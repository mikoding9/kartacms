import { describe, expect, it } from "vitest";
import { originOf, sameServer, secretTarget } from "./secret-target.js";

const FROM = "https://api.example.com/v1/tiles.json";

describe("where a remote layer's secret goes (D-223)", () => {
  it("is the address's own server, whatever its path", () => {
    expect(secretTarget(FROM, "https://API.example.com:443/{z}/{x}/{y}.pbf")).toBe("own");
    expect(secretTarget("http://a.test/t.json", "http://a.test/{z}/{x}/{y}")).toBe("own");
    // Many servers, but the admin wrote them so.
    const many = "https://t{x}.example.com/{z}/{y}";
    expect(secretTarget(many, many)).toBe("own");
    expect(sameServer(many, many)).toBe(true);
    expect(sameServer(many, `${many}?v=2`)).toBe(false);
    expect(sameServer(FROM, "https://api.example.com/other")).toBe(true);
    expect(sameServer(FROM, "http://api.example.com/v1/tiles.json")).toBe(false);
  });

  it("is another server for another name, port or scheme", () => {
    for (const [template, origin] of [
      ["https://tiles.example.com/{z}/{x}/{y}.pbf?k={z}", "https://tiles.example.com"],
      ["https://api.example.com:8443/{z}/{x}/{y}", "https://api.example.com:8443"],
      ["https://api.example.com@evil.test/{z}/{x}/{y}", "https://evil.test"],
      ["https:\\\\evil.test\\{z}\\{x}\\{y}", "https://evil.test"],
    ] as const) {
      expect([template, secretTarget(FROM, template)]).toEqual([template, { origin }]);
    }
    expect(secretTarget("http://a.test/t.json", "https://a.test/{z}/{x}/{y}")).toEqual({
      origin: "https://a.test",
    });
  });

  it("is never http when the address is https", () => {
    expect(secretTarget(FROM, "http://api.example.com/{z}/{x}/{y}.pbf")).toBe("insecure");
    expect(secretTarget(FROM, "http://tiles.example.com/{z}/{x}/{y}.pbf")).toBe("insecure");
  });

  it("is unclear when the tile's numbers are in the server's name", () => {
    for (const template of [
      "https://{z}.example.com/{x}/{y}",
      "https://api.example.com{z}.evil.test/{x}/{y}",
      "https:///t{y}.example.com/{z}/{x}",
      "https://%7Bz%7D.example.com/{x}/{y}",
      "https://a.test:80{z}/{x}/{y}",
      "nonsense",
    ]) {
      expect([template, secretTarget(FROM, template)]).toEqual([template, "unclear"]);
      expect(originOf(template)).toBeUndefined();
    }
  });
});
