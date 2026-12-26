import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";

const read = (file: string) => readFileSync(join(import.meta.dirname, file), "utf8");
const colours = (css: string) =>
  new Map([...css.matchAll(/(--color-[\w-]+): ([^;]+);/g)].map(([, name, value]) => [name, value]));

/** The rules of the first block that starts with `start`. */
function block(css: string, start: string): string {
  const from = css.indexOf(start);
  expect(from).toBeGreaterThan(-1);
  return css.slice(from, css.indexOf("\n}", from));
}

it("draws a map's page in the editor with the light colours that visitors get", () => {
  const theme = read("brand/theme.css");
  const usual = colours(block(theme, "@theme {"));
  const light = colours(block(read("index.css"), "\n.light {"));
  // Tailwind's own red, green and amber are for status, which a page doesn't show.
  const changed = [...colours(block(theme, "\n.dark {")).keys()].filter((name) => usual.has(name));
  expect(changed.length).toBeGreaterThan(20);
  expect([...light.keys()].sort()).toEqual(changed.sort());
  for (const [name, value] of light) expect(value, name).toBe(usual.get(name));
});
