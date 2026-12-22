import { describe, expect, it } from "vitest";
import { catalogueUrl, filtersToSearch, hasFilters, readFilters } from "./api.ts";

describe("explore filters", () => {
  it("reads the filters from the query string, ignoring unknown values", () => {
    expect(readFilters(new URLSearchParams("q=+parks+&type=map&keyword=Green&sort=title"))).toEqual(
      { q: "parks", type: "map", keyword: "Green", sort: "title" },
    );
    expect(readFilters(new URLSearchParams("type=dataset&sort=size&keyword=+"))).toEqual({
      q: "",
      type: null,
      keyword: null,
      sort: "updated",
    });
  });

  it("caps the search at 200 characters", () => {
    expect(readFilters(new URLSearchParams(`q=${"a".repeat(250)}`)).q).toHaveLength(200);
  });

  it("leaves the defaults out of the URL", () => {
    expect(String(filtersToSearch({ q: "", type: null, keyword: null, sort: "updated" }))).toBe("");
    expect(String(filtersToSearch({ q: "a b", type: "layer", keyword: "x", sort: "title" }))).toBe(
      "q=a+b&type=layer&keyword=x&sort=title",
    );
  });

  it("builds the API URL with the page", () => {
    const filters = { q: "roads", type: null, keyword: null, sort: "updated" as const };
    expect(catalogueUrl(filters, 0)).toBe("/pub/catalogue?q=roads&limit=24");
    expect(catalogueUrl(filters, 48)).toBe("/pub/catalogue?q=roads&limit=24&offset=48");
  });

  it("knows when a filter is set (the sort is not a filter)", () => {
    expect(hasFilters({ q: "", type: null, keyword: null, sort: "title" })).toBe(false);
    expect(hasFilters({ q: "", type: "map", keyword: null, sort: "updated" })).toBe(true);
  });
});
