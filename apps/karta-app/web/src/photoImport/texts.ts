/** What the screens of an import say (D-190). */
import { filesText } from "../attachments/files.ts";
import type { FileOutcome, ImportCounts, ImportWay, PhotoImport, PreviewCounts } from "./types.ts";

const n = (count: number) => count.toLocaleString();
const files = (count: number) => (count === 1 ? "1 file" : `${n(count)} files`);
const features = (count: number) => (count === 1 ? "1 feature" : `${n(count)} features`);
const were = (count: number) => (count === 1 ? "was" : "were");
const are = (count: number) => (count === 1 ? "is" : "are");

/** One sentence: what will happen with this field. */
export function previewSentence(c: PreviewCounts): string {
  if (c.matched > 0) {
    return c.existing > 0
      ? `${n(c.matched)} of ${files(c.files)} ${are(c.matched)} new and ${
          c.matched === 1 ? "matches" : "match"
        } ${features(c.features)}. ${n(c.existing)} ${are(c.existing)} already there.`
      : `${n(c.matched)} of ${files(c.files)} ${c.matched === 1 ? "matches" : "match"} ${features(c.features)}.`;
  }
  if (c.existing > 0) {
    return c.existing === c.files
      ? `Nothing new: ${c.files === 1 ? "the file is" : `all ${files(c.files)} are`} already there.`
      : `Nothing new: ${n(c.existing)} of ${files(c.files)} ${are(c.existing)} already there.`;
  }
  if (c.files === 0) return "There are no files in this zip.";
  return c.unmatched === c.files
    ? "No file matches this field."
    : `None of the ${files(c.files)} can be added with this field.`;
}

/** Why nothing can be added; null when something can. */
export function nothingToAdd(c: PreviewCounts): string | null {
  if (c.matched > 0) return null;
  if (c.existing > 0) return "There is nothing new to add.";
  return c.files === 0
    ? "Cancel, and send a zip with photos in it."
    : "Choose another field, or see below why the files are left out.";
}

export interface Group {
  outcome: FileOutcome;
  count: number;
  label: string;
  help?: string;
  /** Each file has a reason of its own. */
  problems?: boolean;
}

const some = (groups: Group[]) => groups.filter((group) => group.count > 0);

/** The files a preview leaves out, by reason. */
export function previewGroups(c: PreviewCounts, way: ImportWay, perFeature?: number): Group[] {
  const limit = perFeature === undefined ? "a limited number of" : `at most ${n(perFeature)}`;
  return some([
    {
      outcome: "unmatched",
      count: c.unmatched,
      label: "No feature found",
      help:
        way === "name_has_value"
          ? "No feature has a value like the name of these files."
          : "No feature has the name of these files in this field.",
    },
    {
      outcome: "several",
      count: c.several,
      label: "More than one possibility",
      help: "It isn't clear where these belong, so they are not added anywhere.",
      problems: true,
    },
    {
      outcome: "over_limit",
      count: c.overLimit,
      label: "Too many for one feature",
      help: `A feature can have ${limit} photos and files. A feature that would get more gets none of these.`,
    },
    {
      outcome: "unusable",
      count: c.unusable,
      label: "Can't be used",
      problems: true,
    },
    {
      outcome: "repeated",
      count: c.repeated,
      label: "Twice in the zip",
      help: "The same photo or file for the same feature is added once.",
    },
    {
      outcome: "existing",
      count: c.existing,
      label: "Already there",
      help: "Their feature has these already. They are not added again.",
    },
  ]);
}

/** What became of the files, once an import has begun. */
export function reportGroups(c: ImportCounts): Group[] {
  return some([
    { outcome: "added", count: c.added, label: "Added" },
    {
      outcome: "skipped",
      count: c.skipped,
      label: "Already there",
      help: "Their feature had these already, so they were not added again.",
    },
    { outcome: "refused", count: c.refused, label: "Could not be added", problems: true },
    { outcome: "unmatched", count: c.unmatched, label: "No single feature found", problems: true },
    { outcome: "unusable", count: c.unusable, label: "Can't be used", problems: true },
    {
      outcome: "waiting",
      count: c.waiting,
      label: "Not added yet",
      help: "The import ended before it came to these.",
    },
  ]);
}

/** How far an import is, in files. */
export function importedSoFar(c: ImportCounts): { done: number; total: number } {
  const done = c.added + c.skipped + c.refused;
  return { done, total: done + c.waiting };
}

export const addedText = (count: number) =>
  count === 0 ? "Nothing was added." : `${filesText(count)} ${were(count)} added.`;

/** Sending the same zip again finishes what was left. */
export const SEND_AGAIN =
  "To add the rest, send the same zip again. What is already there is not added twice.";

/** One line for the list of imports. */
export function importLine(item: PhotoImport): string {
  const c = item.counts;
  const left = c.unmatched + c.unusable + c.refused;
  const percent = `${Math.floor((item.progress ?? 0) * 100)} %`;
  switch (item.status) {
    case "uploading":
      return "The zip isn't all here yet.";
    case "reading":
      return `Looking into the zip: ${percent}`;
    case "preview":
      return "Ready for you to check. Nothing is added yet.";
    case "importing": {
      const { done, total } = importedSoFar(c);
      return `Adding: ${n(done)} of ${n(total)}`;
    }
    case "undone":
      return "Undone. What it added was removed.";
    case "stopped":
      return `Stopped. ${addedText(c.added)}`;
    case "failed":
      return `Failed. ${addedText(c.added)}`;
    case "done":
      return [
        addedText(c.added),
        c.skipped > 0 && `${n(c.skipped)} ${were(c.skipped)} already there.`,
        left > 0 && `${n(left)} ${were(left)} left out.`,
      ]
        .filter(Boolean)
        .join(" ");
  }
}

const COUNTER = /^(?:[ _-]\d{1,3}| ?\(\d{1,3}\))?$/;
const plain = (text: string) => text.normalize("NFC").toLowerCase();

/**
 * Where in a file's path, or in a field's value, the part that matched stands, to
 * make it stand out; null when that isn't certain.
 */
export function matchedPart(
  path: string,
  value: string,
  way: ImportWay,
): { in: "path" | "value"; start: number; end: number } | null {
  const nameAt = path.lastIndexOf("/") + 1;
  const name = path.slice(nameAt);
  // A letter whose lower case is longer would move the rest.
  const same = (text: string) => plain(text).length === text.length;
  if (!same(path) || !same(value)) return null;
  if (way === "field_has_name") {
    const start = plain(value).indexOf(plain(name));
    return start < 0 ? null : { in: "value", start, end: start + name.length };
  }
  const wanted = plain(value.trim());
  if (wanted === "") return null;
  const dot = name.lastIndexOf(".");
  const stem = dot > 0 ? name.slice(0, dot) : name;
  if (plain(stem).startsWith(wanted) && COUNTER.test(stem.slice(wanted.length))) {
    return { in: "path", start: nameAt, end: nameAt + wanted.length };
  }
  // The nearest folder first.
  let end = nameAt - 1;
  while (end > 0) {
    const start = path.lastIndexOf("/", end - 1) + 1;
    if (plain(path.slice(start, end)) === wanted) return { in: "path", start, end };
    end = start - 1;
  }
  return null;
}
