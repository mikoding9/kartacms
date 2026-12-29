/**
 * `pnpm api:guard` (D-220): fails when the API changed since the last release
 * in a way that breaks a client and isn't named in openapi/breaking.md, or when
 * a guide names an internal operation, or an experimental one without that word. Runs with plain Node, before any install.
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { findBreaks, judge, type OpenApiDocument } from "../openapi/breaks.ts";
import { findInternalNames, isGuide } from "../openapi/internal-names.ts";

const ROOT = fileURLToPath(new URL("../../../../../", import.meta.url));
const FOLDER = "apps/karta-app/server/openapi";
const FILES = ["admin.json", "pub.json"];
const NAMED = `${FOLDER}/breaking.md`;

const git = (...args: string[]) =>
  execFileSync("git", args, { cwd: ROOT, encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
const read = (file: string) => readFileSync(join(ROOT, file), "utf8");

/** The highest version, not the nearest one: a release can be on a branch of its own. */
function lastRelease(): string {
  const tag = git("tag", "--list", "v*", "--sort=-version:refname")
    .split("\n")
    .find((name) => /^v\d+\.\d+\.\d+$/.test(name));
  if (!tag) throw new Error("There is no release tag here. Get them with: git fetch --tags");
  return tag;
}

const release = lastRelease();
const documents = FILES.map((file) => JSON.parse(read(`${FOLDER}/${file}`)) as OpenApiDocument);
const found = FILES.flatMap((file, i) =>
  findBreaks(
    JSON.parse(git("show", `${release}:${FOLDER}/${file}`)) as OpenApiDocument,
    documents[i] as OpenApiDocument,
  ),
);
const breaks = [...new Set(found)];
const { unnamed, stale, malformed } = judge(breaks, read(NAMED));

const pages = git("ls-files", "--cached", "--others", "--exclude-standard", "docs", "apps/site")
  .split("\n")
  .filter((file) => isGuide(file) && existsSync(join(ROOT, file)))
  .map((file) => ({ file, text: read(file) }));
const internal = findInternalNames(pages, documents);

// The lines to paste go to stdout, alone; what to do with them to stderr.
if (unnamed.length > 0) {
  console.error(
    `Breaks since ${release} that nobody decided on: ${unnamed.length}. Undo them, or add these lines to ${NAMED}, each with its decision's number:\n`,
  );
  for (const what of unnamed) console.log(`- D-???: ${what}`);
  console.error("");
}
if (stale.length > 0) {
  console.error(
    `In ${NAMED}, but not a break since ${release}, or there twice. Remove these lines (after a release, all of them):\n`,
  );
  for (const what of stale) console.error(`  ${what}`);
  console.error("");
}
if (malformed.length > 0) {
  console.error(`In ${NAMED}, but not of the form "- D-220: what broke":\n`);
  for (const item of malformed) console.error(`  ${item}`);
  console.error("");
}
if (internal.length > 0) {
  console.error(
    "Guides that name an internal operation, or an experimental one (D-254) without the word “experimental”:\n",
  );
  for (const { file, line, written, operations } of internal) {
    console.error(`  ${file}:${line}: ${written} (${operations.join(", ")})`);
  }
  console.error("");
}
if (unnamed.length + stale.length + malformed.length + internal.length > 0) {
  process.exitCode = 1;
} else {
  console.error(
    `The API keeps its promise: compared with ${release}, ${breaks.length} named breaks; ${pages.length} pages name no internal operation.`,
  );
}
