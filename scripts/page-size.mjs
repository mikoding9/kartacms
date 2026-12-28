#!/usr/bin/env node
// What a visitor's browser downloads to show a map, against a committed baseline.
//
//   pnpm size             print the sizes and compare them with the baseline
//   pnpm size --update    accept the sizes of this build as the new baseline
//
// It reads the web package's build (`pnpm build` first) through Vite's manifest.
// Sizes are bytes as sent: the Brotli copies that the build makes (web/vite.config.ts), and
// for what has none, gzip at zlib's default level, about what Caddy sends.
// Only content is measured: a file's hashed name never counts, and a file is
// named without its hash, so a renamed chunk is still the same file.
//
// The visitor's page is the map viewer at /m/<slug>:
// - first load: viewer.html, and the scripts and styles the browser fetches
//   before the map shows: the entry, the viewer it imports for /m/, what both
//   import statically, their CSS, and MapLibre's worker;
// - on demand: what the viewer imports only when a map needs it (data blocks,
//   own CSS, Markdown…). The other pages of viewer.html, /explore and
//   /preview, are not a map visitor's and are left out.
// Fonts and images are left out too: a browser fetches only those a map uses.
//
// More than 5% over the baseline in the first load of the viewer, or of the
// panel, is a warning (a GitHub annotation in CI), never a failure.
import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { gzipSync } from "node:zlib";

const root = join(import.meta.dirname, "..");
const DIST = join(root, "apps/karta-app/web/dist");
const BASELINE = join(root, "apps/karta-app/web/page-size.json");

/** How far the first load may move before it is worth a word. */
export const THRESHOLD = 0.05;

/**
 * The viewer page, and what is imported at once on /m/<slug>: by its entry (src/viewer/main.tsx),
 * and by the viewer itself. The parts of a designed page, some 5 KB, count as on demand.
 */
export const VIEWER = {
  html: "viewer.html",
  start: ["src/viewer/ViewerApp.tsx", "src/viewer/gl.ts"],
};
/** The admin panel. */
export const PANEL = { html: "index.html", start: [] };

const SCRIPT = /\.(js|mjs)$/;

/** A built file's name without Vite's content hash: `assets/maplibre-Cy3Vkivp.js` is `assets/maplibre.js`. */
export const withoutHash = (file) => file.replace(/-[A-Za-z0-9_-]{8}(\.[a-z0-9]+)$/, "$1");

/**
 * The built files of a page, from Vite's manifest: `first` is what loads at
 * the start, `later` what its dynamic imports can bring. The dynamic imports
 * of the entry itself choose between pages, so those not in `start` are other
 * pages and are not followed.
 */
export function pageFiles(manifest, { html, start }) {
  const chunk = (key) => {
    const found = manifest[key];
    if (!found) throw new Error(`${key} is not in Vite's manifest: was it renamed?`);
    return found;
  };
  const otherPages = new Set((chunk(html).dynamicImports ?? []).filter((k) => !start.includes(k)));
  const first = new Set([html]);
  const later = new Set();
  const seen = new Set();
  const waiting = [];
  // Every chunk reached by static imports from `key`, with its CSS and worker scripts.
  const collect = (key, into) => {
    if (seen.has(key)) return;
    seen.add(key);
    const { file, imports = [], dynamicImports = [], css = [], assets = [] } = chunk(key);
    for (const f of [file, ...css, ...assets.filter((a) => SCRIPT.test(a))]) into.add(f);
    for (const k of imports) collect(k, into);
    for (const k of dynamicImports) if (!otherPages.has(k)) waiting.push(k);
  };
  for (const key of [html, ...start]) collect(key, first);
  // What was only waiting when the first load was complete comes later.
  while (waiting.length > 0) collect(waiting.pop(), later);
  for (const f of first) later.delete(f);
  return { first: [...first], later: [...later] };
}

/** Sizes by name without hash, largest first; files sharing a name are added up. */
export function sizes(files, sizeOf) {
  const byName = new Map();
  for (const file of files) {
    const name = withoutHash(file);
    byName.set(name, (byName.get(name) ?? 0) + sizeOf(file));
  }
  return Object.fromEntries([...byName].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])));
}

/** What a browser gets of a built file, in bytes. */
function sentSize(file) {
  const copy = join(DIST, `${file}.br`);
  return existsSync(copy) ? statSync(copy).size : gzipSync(readFileSync(join(DIST, file))).length;
}

const total = (files) => Object.values(files).reduce((sum, n) => sum + n, 0);

/** The numbers of one build, in the baseline's shape. */
export function measure(manifest, sizeOf) {
  const viewer = pageFiles(manifest, VIEWER);
  const first = sizes(viewer.first, sizeOf);
  const panel = sizes(pageFiles(manifest, PANEL).first, sizeOf);
  return {
    viewer: {
      firstLoad: total(first),
      onDemand: total(sizes(viewer.later, sizeOf)),
      files: first,
    },
    panel: { firstLoad: total(panel), files: panel },
  };
}

/**
 * The first load of a page, `viewer` or `panel`, against the baseline: `grew` or `shrank` when it
 * moved by more than the threshold, with the files that moved most.
 */
export function compare(baseline, current, page = "viewer", threshold = THRESHOLD) {
  const before = baseline[page].firstLoad;
  const after = current[page].firstLoad;
  const change = (after - before) / before;
  const names = new Set([
    ...Object.keys(baseline[page].files),
    ...Object.keys(current[page].files),
  ]);
  const moved = [...names]
    .map((name) => {
      const was = baseline[page].files[name] ?? 0;
      const is = current[page].files[name] ?? 0;
      return { name, was, is, by: is - was };
    })
    .filter((f) => f.by !== 0)
    .sort((a, b) => Math.abs(b.by) - Math.abs(a.by) || a.name.localeCompare(b.name));
  const verdict = change > threshold ? "grew" : change < -threshold ? "shrank" : "same";
  return { page, verdict, before, after, change, moved };
}

const kb = (bytes) => `${(bytes / 1024).toFixed(1)} kB`;
const sign = (n) => (n > 0 ? "+" : n < 0 ? "−" : "±");
const signed = (bytes) => `${sign(bytes)}${kb(Math.abs(bytes))}`;
const percent = (change) => `${sign(change)}${(Math.abs(change) * 100).toFixed(1)}%`;

/** One line per file that moved, the largest moves first. */
export function movedLines(moved, most = 5) {
  return moved.slice(0, most).map((f) => {
    if (f.was === 0) return `${f.name}: new, ${kb(f.is)}`;
    if (f.is === 0) return `${f.name}: gone, was ${kb(f.was)}`;
    return `${f.name}: ${kb(f.was)} → ${kb(f.is)} (${signed(f.by)})`;
  });
}

/** What to say about a comparison: nothing when the size stayed within the threshold. */
export function message(result, threshold = THRESHOLD) {
  if (result.verdict === "same") return undefined;
  const limit = `${threshold * 100}%`;
  const numbers = `${kb(result.before)} → ${kb(result.after)} as sent (${percent(result.change)})`;
  const files = movedLines(result.moved);
  const accept = "pnpm build && pnpm size --update";
  const [page, load] = {
    viewer: ["visitor's page", "map viewer's first load"],
    panel: ["admin panel", "admin panel's first load"],
  }[result.page];
  return result.verdict === "grew"
    ? {
        level: "warning",
        title: `The ${page} grew by more than ${limit}`,
        lines: [
          `The ${load}: ${numbers}.`,
          "What changed most:",
          ...files.map((line) => `  ${line}`),
          `If this is meant, accept the new size: ${accept}`,
        ],
      }
    : {
        level: "notice",
        title: `The ${page} shrank by more than ${limit}`,
        lines: [
          `The ${load}: ${numbers}.`,
          "What changed most:",
          ...files.map((line) => `  ${line}`),
          `Keep the gain: write the new baseline with ${accept}`,
        ],
      };
}

/** A GitHub workflow command: an annotation on the run and the pull request. */
export function annotation({ level, title, lines }, file) {
  const data = (text) =>
    text.replaceAll("%", "%25").replaceAll("\r", "%0D").replaceAll("\n", "%0A");
  const property = (text) => data(text).replaceAll(":", "%3A").replaceAll(",", "%2C");
  return `::${level} file=${property(file)},title=${property(title)}::${data(lines.join("\n"))}`;
}

function main(args) {
  const unknown = args.filter((a) => a !== "--update");
  if (unknown.length > 0) {
    console.error(`Unknown option ${unknown[0]}. Usage: pnpm size [--update]`);
    return 2;
  }
  const manifestFile = join(DIST, ".vite/manifest.json");
  if (!existsSync(manifestFile)) {
    console.error(`No build at ${relative(root, DIST)}: run pnpm build first.`);
    return 1;
  }
  const manifest = JSON.parse(readFileSync(manifestFile, "utf8"));
  const current = measure(manifest, sentSize);
  const baselineFile = relative(root, BASELINE);

  console.log("Sizes as sent (Brotli, or gzip):");
  console.log(`  map viewer, first load  ${kb(current.viewer.firstLoad).padStart(10)}`);
  console.log(`  map viewer, on demand   ${kb(current.viewer.onDemand).padStart(10)}`);
  console.log(`  admin panel, first load ${kb(current.panel.firstLoad).padStart(10)}`);
  console.log("The map viewer's first load:");
  for (const [name, size] of Object.entries(current.viewer.files)) {
    console.log(`  ${kb(size).padStart(10)}  ${name}`);
  }

  if (args.includes("--update")) {
    writeFileSync(BASELINE, `${JSON.stringify(current, null, 2)}\n`);
    console.log(`Wrote ${baselineFile}.`);
    return 0;
  }
  if (!existsSync(BASELINE)) {
    console.error(`No baseline at ${baselineFile}: write it with pnpm size --update.`);
    return 1;
  }
  const baseline = JSON.parse(readFileSync(BASELINE, "utf8"));
  const results = [compare(baseline, current), compare(baseline, current, "panel")];
  const [result, panel] = results;
  console.log(
    `Against ${baselineFile}: first load ${percent(result.change)} of ${kb(result.before)}, ` +
      `on demand ${signed(current.viewer.onDemand - baseline.viewer.onDemand)}, ` +
      `panel ${percent(panel.change)} of ${kb(panel.before)}.`,
  );
  for (const said of results.map((r) => message(r))) {
    if (!said) continue;
    console.log(`${said.title}\n${said.lines.join("\n")}`);
    // A warning, never a failure: the size may be worth it, and a person decides.
    if (process.env.GITHUB_ACTIONS === "true") console.log(annotation(said, baselineFile));
  }
  return 0;
}

if (import.meta.main) process.exitCode = main(process.argv.slice(2));
