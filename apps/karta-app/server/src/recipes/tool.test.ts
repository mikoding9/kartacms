/** The checks of a custom tool's manifest and parameters (D-260), with the shared fixtures. */
import { readFileSync } from "node:fs";
import { checkParams, type ToolManifest } from "@karta/job-types/tool";
import { manifestProblems } from "@karta/job-types/tool-manifest";
import { describe, expect, it } from "vitest";

const fixture = (name: string) =>
  JSON.parse(
    readFileSync(
      new URL(`../../../../../packages/schemas/tools/fixtures/${name}.json`, import.meta.url),
      "utf8",
    ),
  );

interface ManifestCase {
  name: string;
  valid: boolean;
  rule?: string | number;
  set?: Record<string, unknown>;
  remove?: string[];
}
const { manifest, cases }: { manifest: ToolManifest; cases: ManifestCase[] } = fixture("manifests");

/** The manifest of a case; a path has a slash between its steps. */
function changed({ set = {}, remove = [] }: ManifestCase): unknown {
  const copy = structuredClone(manifest);
  const parent = (path: string[]) =>
    // biome-ignore lint/suspicious/noExplicitAny: any place in the manifest
    path.slice(0, -1).reduce((at: any, key) => at[key], copy);
  for (const [path, value] of Object.entries(set)) {
    const keys = path.split("/");
    parent(keys)[keys.at(-1) as string] = value;
  }
  for (const path of remove) {
    const keys = path.split("/");
    const at = parent(keys);
    if (Array.isArray(at)) at.splice(Number(keys.at(-1)), 1);
    else delete at[keys.at(-1) as string];
  }
  return copy;
}

describe("manifestProblems", () => {
  it.each(cases.map((item) => [item.name, item] as const))("%s", (_, item) => {
    const problems = manifestProblems(changed(item));
    if (item.valid) expect(problems).toEqual([]);
    else expect(problems).not.toEqual([]);
  });

  it("says where", () => {
    expect(manifestProblems({ ...manifest, inputs: [{ name: "a", kind: "table" }] })).toEqual([
      "inputs[0].kind: must be vector or raster",
    ]);
    for (const value of [null, [], "x", 1]) expect(manifestProblems(value)).toHaveLength(1);
  });

  it("refuses more than 64 KB, and names that only an object's prototype has", () => {
    const properties = Object.fromEntries(
      Array.from({ length: 40 }, (_, i) => [
        `p${i}`,
        { type: "string", description: "é".repeat(1000) },
      ]),
    );
    const large = { ...manifest, params: { ...manifest.params, required: [], properties } };
    expect(manifestProblems(large)).toEqual([expect.stringContaining("64 KB")]);
    const odd = JSON.parse('{"__proto__": {"type": "string"}, "constructor": 1}');
    expect(manifestProblems({ ...manifest, ...odd, constructor: 1 })).not.toEqual([]);
  });
});

describe("checkParams", () => {
  const { cases: params } = fixture("params") as {
    cases: { name: string; valid: boolean; params: unknown; becomes?: unknown }[];
  };
  it.each(params.map((item) => [item.name, item] as const))("%s", (_, item) => {
    const checked = checkParams(manifest, item.params);
    if (item.valid) expect(checked).toEqual({ params: item.becomes, problems: [] });
    else expect(checked.problems).not.toEqual([]);
  });

  it("refuses what is no number, and settings that only a prototype has", () => {
    for (const share of [Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(checkParams(manifest, { label: "a", share }).problems).toHaveLength(1);
    }
    const odd = JSON.parse('{"label": "a", "__proto__": 1, "toString": 1}');
    expect(checkParams(manifest, odd).problems.map((p) => p.path)).toEqual([
      "__proto__",
      "toString",
    ]);
  });
});
