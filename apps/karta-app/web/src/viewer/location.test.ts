import { describe, expect, it } from "vitest";
import {
  embedFromSearch,
  isKey,
  keyFromHash,
  parseViewerLocation,
  slugFromPath,
} from "./location.ts";

const KEY = `karta_abcdefgh23_${"A".repeat(40)}x_-`;

describe("viewer location", () => {
  it("reads the slug from /m/<slug>", () => {
    expect(slugFromPath("/m/city-parks")).toBe("city-parks");
    expect(slugFromPath("/m/city-parks/")).toBe("city-parks");
    expect(slugFromPath("/m/caf%C3%A9")).toBe("café");
    expect(slugFromPath("/m/")).toBeNull();
    expect(slugFromPath("/m")).toBeNull();
    expect(slugFromPath("/m/a/b")).toBeNull();
    expect(slugFromPath("/m/%E0%A4%A")).toBeNull();
  });

  it("reads the key from the fragment only", () => {
    expect(keyFromHash(`#key=${KEY}`)).toBe(KEY);
    expect(keyFromHash(`key=${KEY}`)).toBe(KEY);
    expect(keyFromHash("#other=1")).toBeNull();
    expect(keyFromHash("#key=")).toBeNull();
    expect(keyFromHash("")).toBeNull();
    const parsed = parseViewerLocation({
      pathname: "/m/city",
      search: `?key=${KEY}`,
      hash: "",
    });
    expect(parsed.key).toBeNull();
  });

  it("recognises embed mode", () => {
    expect(embedFromSearch("?embed=1")).toBe(true);
    expect(embedFromSearch("?embed=true")).toBe(true);
    expect(embedFromSearch("?embed=0")).toBe(false);
    expect(embedFromSearch("")).toBe(false);
  });

  it("parses a whole key-shared address", () => {
    expect(
      parseViewerLocation({ pathname: "/m/city", search: "?embed=1", hash: `#key=${KEY}` }),
    ).toEqual({ slug: "city", key: KEY, embed: true });
  });

  it("accepts only well-formed keys", () => {
    expect(isKey(KEY)).toBe(true);
    expect(isKey("karta_ABCDEFGH23_x")).toBe(false);
    expect(isKey(`karta_abcdefgh18_${"A".repeat(43)}`)).toBe(false);
    expect(isKey(`${KEY}=`)).toBe(false);
  });
});
