import { describe, expect, it } from "vitest";
import { embedSnippet, keyLink, viewerUrl } from "./share.ts";

describe("share links", () => {
  it("builds the viewer link, the key link and the embed snippet", () => {
    expect(viewerUrl("https://maps.example.org", "city")).toBe("https://maps.example.org/m/city");
    expect(viewerUrl("https://maps.example.org", "city", true)).toBe(
      "https://maps.example.org/m/city?embed=1",
    );
    expect(keyLink("https://maps.example.org", "city", "karta_k")).toBe(
      "https://maps.example.org/m/city#key=karta_k",
    );
    expect(keyLink("https://maps.example.org", "city", "karta_k", true)).toBe(
      "https://maps.example.org/m/city?embed=1#key=karta_k",
    );
    expect(embedSnippet("https://x/m/a?embed=1", 'Parks & "more" <b>')).toBe(
      '<iframe src="https://x/m/a?embed=1" title="Parks &amp; &quot;more&quot; &lt;b&gt;" ' +
        'width="100%" height="480" style="border:0" loading="lazy" allowfullscreen></iframe>',
    );
  });
});
