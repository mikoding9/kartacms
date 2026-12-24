/** Links, images, Markdown and address templates (D-188, D-189), in the package both sides share. */
import { fillTemplate, templateProblem } from "@karta/job-types/address-template";
import { displayProblem, fittingDisplay, isWholeNumber } from "@karta/job-types/field-display";
import { describe, expect, it } from "vitest";

const PHOTO = "https://photos.example.com/{value}.jpg";

describe("an address template (D-188)", () => {
  it.each([
    PHOTO,
    "https://example.com/?id={value}",
    "https://example.com?id={value}",
    "https://example.com:8443/a#{value}",
    "HTTPS://example.com/{value}/{value}/{value}/{value}/{value}",
    "https://[2001:db8::1]/{value}",
    "https://example.com/@{value}",
    "https://example.com//{value}",
  ])("takes %s", (template) => {
    expect(templateProblem(template)).toBeUndefined();
    expect(templateProblem(template, "image")).toBeUndefined();
  });

  it.each([
    ["https://example.com/a.jpg", "needs {value}"],
    ["https://example.com/{value}{value}{value}{value}{value}{value}", "at most 5 times"],
    ["https://example.com/{id}/{value}", "braces"],
    ["https://example.com/{{value}}", "braces"],
    ["https://example.com/{value}}", "braces"],
    ["https://{value}/a", "after the host"],
    ["https://{value}.example.com/a", "after the host"],
    ["https://example.com{value}", "after the host"],
    ["https://example.com:{value}/", "after the host"],
    ["https://example.com:80{value}/", "after the host"],
    ["https://{value}@example.com/", "user name"],
    ["https://me:secret@example.com/{value}", "user name"],
    ["https://@example.com/{value}", "user name"],
    ["https://example.com\\@evil.example/{value}", "backslash"],
    ["https:\\\\example.com/{value}", "backslash"],
    ["https:///{value}/a", "must start with"],
    ["https:/example.com/{value}", "must start with"],
    ["//example.com/{value}", "must start with"],
    ["{value}", "must start with"],
    ["{value}://example.com/", "must start with"],
    ["javascript:alert({value})", "must start with"],
    ["data:text/html,{value}", "must start with"],
    ["ftp://example.com/{value}", "must start with"],
    [" https://example.com/{value}", "spaces"],
    ["https://example.com/a b/{value}", "spaces"],
    ["https://example.com/\n{value}", "spaces"],
    ["https://exa\u0000mple.com/{value}", "spaces"],
    ["https://example.com/\u202e{value}", "spaces"],
    ["https://example.com:99999/{value}", "not a valid one"],
    ["https://exa%mple.com/{value}", "not a valid one"],
    [`https://example.com/${"a".repeat(500)}{value}`, "at most 500"],
  ])("refuses %j", (template, why) => {
    expect(templateProblem(template)).toContain(why);
    expect(fillTemplate(template, "1")).toBeUndefined();
  });

  it("is https for an image", () => {
    expect(templateProblem("http://example.com/{value}")).toBeUndefined();
    expect(templateProblem("http://example.com/{value}", "image")).toContain("https://");
  });

  it.each([
    ["A-12", "A-12"],
    ["a/b", "a%2Fb"],
    ["../../x", "..%2F..%2Fx"],
    ["a?b#c", "a%3Fb%23c"],
    ["100%", "100%25"],
    ["%2e%2e", "%252e%252e"],
    ["//evil.example", "%2F%2Fevil.example"],
    ["@evil.example", "%40evil.example"],
    ["\\evil", "%5Cevil"],
    ["old oak", "old%20oak"],
    ["🌳", "%F0%9F%8C%B3"],
    ["$&$1", "%24%26%241"],
    ["{value}", "%7Bvalue%7D"],
    ["a\r\nb", "a%0D%0Ab"],
    ["javascript:alert(1)", "javascript%3Aalert(1)"],
  ])("fills in %j", (value, encoded) => {
    expect(fillTemplate(PHOTO, value)).toBe(`https://photos.example.com/${encoded}.jpg`);
    const twice = fillTemplate("https://example.com/{value}?q={value}", value);
    expect(new URL(twice ?? "").origin).toBe("https://example.com");
    expect(new URL(twice ?? "").searchParams.get("q")).toBe(value);
  });

  it.each(["", "  ", ".", "..", "\ud83c", "a\udf33", "x".repeat(1001)])(
    "gives no address for %j",
    (value) => {
      expect(fillTemplate(PHOTO, value)).toBeUndefined();
    },
  );

  it("takes the longest value", () => {
    expect(fillTemplate(PHOTO, "x".repeat(1000))).toHaveLength(PHOTO.length - 7 + 1000);
  });
});

describe("which fields can be shown how", () => {
  it("knows the whole-number types", () => {
    for (const type of ["smallint", "integer", "bigint", "numeric(10,0)", "numeric(10, 0)"]) {
      expect(isWholeNumber(type)).toBe(true);
    }
    for (const type of ["numeric", "numeric(10,2)", "real", "double precision", "integer[]"]) {
      expect(isWholeNumber(type)).toBe(false);
    }
  });

  it.each([
    ["text", { display: "link" as const }, undefined],
    ["text", { display: "image" as const, template: PHOTO }, undefined],
    ["text", { display: "markdown" as const }, undefined],
    ["bigint", { display: "image" as const, template: PHOTO }, undefined],
    ["text", {}, undefined],
    ["bigint", { display: "link" as const }, "needs an address"],
    ["bigint", { display: "markdown" as const }, "only text can"],
    ["double precision", { display: "link" as const, template: PHOTO }, "only text can"],
    ["date", { display: "link" as const, template: PHOTO }, "only text can"],
    ["text", { template: PHOTO }, "Only a link or an image"],
    ["text", { display: "markdown" as const, template: PHOTO }, "Only a link or an image"],
    ["text", { display: "link" as const, template: "https://{value}" }, "after the host"],
  ])("%s with %j", (type, settings, problem) => {
    if (problem) {
      expect(displayProblem(type, settings)).toContain(problem);
      expect(fittingDisplay(type, settings)).toEqual({});
    } else {
      expect(displayProblem(type, settings)).toBeUndefined();
      expect(fittingDisplay(type, settings)).toEqual(settings);
    }
  });
});
