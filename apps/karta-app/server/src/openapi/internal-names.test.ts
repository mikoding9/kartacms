import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import type { OpenApiDocument } from "./breaks.ts";
import { findInternalNames, isGuide } from "./internal-names.ts";
import { SNAPSHOT_DIR, SNAPSHOTS } from "./snapshot.js";

const level = (stability: string) => ({ "x-stability-level": stability });
const api: OpenApiDocument = {
  servers: [{ url: "/api" }],
  paths: {
    "/layers/{id}": { get: level("stable"), delete: level("internal") },
    "/layers/{id}/draft": { get: level("internal"), put: level("internal") },
    "/layers/{id}/items/count": { get: level("internal") },
    "/layers/{id}/items/{fid}": { get: level("stable") },
    "/recipes": { post: level("experimental") },
    "/stats": { get: level("internal"), post: level("stable") },
  },
};
const found = (text: string) =>
  findInternalNames([{ file: "docs/a.md", text }], [api]).map((f) => `${f.line} ${f.operations}`);

describe("internal operations in guides (D-220)", () => {
  it("are found as a method and a path", () => {
    expect(found("Text.\n\nSend `DELETE /api/layers/{id}`.")).toEqual([
      "3 DELETE /api/layers/{id}",
    ]);
    expect(found("Send `GET /api/layers/{id}` or `GET /api/unknown`.")).toEqual([]);
    expect(found("`GET /api/layers/:id/draft?full=1`, then")).toEqual([
      "1 GET /api/layers/{id}/draft",
    ]);
    expect(found("then `PUT …/draft`")).toEqual(["1 PUT /api/layers/{id}/draft"]);
  });

  it("are found as a path alone, unless it can mean a stable one", () => {
    expect(found("| `/api/layers/<layer>/draft` | The draft |")).toHaveLength(1);
    expect(found("See `/api/stats`.")).toEqual([]);
    expect(found("See `/api/layers/{id}`.")).toEqual([]);
  });

  it("are found in commands, by the method curl uses", () => {
    expect(found('curl -X DELETE "$KARTA_URL/api/layers/$id"')).toHaveLength(1);
    expect(found('curl "$KARTA_URL/api/layers/$id" -X DELETE')).toHaveLength(1);
    expect(found('api "$KARTA_URL/api/layers/$id"')).toEqual([]);
    expect(found('curl https://maps.example.org/api/stats | jq ".a"')).toEqual([
      "1 GET /api/stats",
    ]);
    expect(found("jq -n '{}' | curl -d @- \"$KARTA_URL/api/stats\"")).toEqual([]);
    expect(found("curl -d a=1 $OTHER | curl $KARTA_URL/api/stats")).toHaveLength(1);
    expect(found('Text\ncurl -sS \\\n  -T file \\\n  "$KARTA_URL/api/layers/1/draft"')).toEqual([
      "4 PUT /api/layers/{id}/draft",
    ]);
  });

  it("are told apart from a parameter in the same place", () => {
    expect(found("`GET /api/layers/{id}/items/count`")).toHaveLength(1);
    expect(found("`GET /api/layers/{id}/items/{fid}`")).toEqual([]);
  });

  it("are found when they are experimental, unless the page says so (D-254)", () => {
    expect(found("Send `POST /api/recipes`.")).toEqual(["1 POST /api/recipes"]);
    expect(found("This is experimental.\n\nSend `POST /api/recipes`.")).toEqual([]);
    expect(found("Experimental. Send `DELETE /api/layers/{id}`.")).toHaveLength(1);
  });

  it("are looked for in guides, not in records of how Karta is built", () => {
    const guides = [
      "docs/automation.md",
      "apps/site/src/content/docs/docs/guides/webhooks.md",
      "apps/site/src/pages/index.astro",
    ];
    const others = [
      "docs/architecture/02-karta-app.md",
      "docs/decisions/decision-log.md",
      "docs/roadmap.md",
      "docs/status.md",
      "apps/site/plan/site-map.md",
      "apps/site/src/content/docs/docs/project/changelog.md",
      "apps/site/src/content/docs/docs/project/roadmap.mdx",
      "docs/brand/svg/karta-mark.svg",
      "README.md",
    ];
    expect([...guides, ...others].filter(isGuide)).toEqual(guides);
  });

  it("are in none of the guides", () => {
    const root = fileURLToPath(new URL("../../../../../", import.meta.url));
    const files = execFileSync(
      "git",
      ["ls-files", "--cached", "--others", "--exclude-standard", "docs", "apps/site"],
      { cwd: root, encoding: "utf8" },
    )
      .split("\n")
      .filter((file) => isGuide(file) && existsSync(root + file));
    expect(files).toContain("docs/automation.md");
    const documents = SNAPSHOTS.map(({ file }) =>
      JSON.parse(readFileSync(new URL(file, SNAPSHOT_DIR), "utf8")),
    );
    const pages = files.map((file) => ({ file, text: readFileSync(root + file, "utf8") }));
    expect(findInternalNames(pages, documents)).toEqual([]);
  });
});
