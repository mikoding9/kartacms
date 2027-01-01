import { describe, expect, it } from "vitest";
import { csvCell, filesCsv } from "./csv.ts";
import { zipProblem } from "./sendZip.ts";
import { makeImport, makePreviewCounts } from "./testing.ts";
import {
  importLine,
  leftOutGroups,
  matchedPart,
  nothingToAdd,
  previewSentence,
  reportGroups,
} from "./texts.ts";
import type { ImportWay, PreviewCounts } from "./types.ts";

describe("what a preview says", () => {
  it.each<[Partial<PreviewCounts>, string]>([
    [{ unmatched: 28 }, "912 of 940 files match 805 features."],
    [{ files: 1, matched: 1, features: 1 }, "The file matches a feature."],
    [{ files: 1, matched: 0, unmatched: 1 }, "The file doesn't match this field."],
    [{ files: 1, matched: 0, several: 1 }, "The file can't be added with this field."],
    [{ files: 1, matched: 0, existing: 1 }, "Nothing new: the file is already there."],
    [
      { matched: 28, features: 20, existing: 912 },
      "28 of 940 files are new and match 20 features. 912 are already there.",
    ],
    [{ matched: 0, existing: 940 }, "Nothing new: all 940 files are already there."],
    [{ matched: 0, existing: 1, unmatched: 939 }, "Nothing new: 1 of 940 files is already there."],
    [{ matched: 0, unmatched: 940 }, "No file matches this field."],
    [
      { matched: 0, unmatched: 900, several: 40 },
      "None of the 940 files can be added with this field.",
    ],
    [{ files: 0, matched: 0 }, "There are no files in this zip."],
  ])("%j", (counts, text) => {
    expect(previewSentence(makePreviewCounts(counts))).toBe(text);
  });

  it("gives a reason when nothing can be added", () => {
    expect(nothingToAdd(makePreviewCounts())).toBeNull();
    expect(nothingToAdd(makePreviewCounts({ matched: 0, existing: 3 }))).toMatch(/nothing new/);
    expect(nothingToAdd(makePreviewCounts({ matched: 0, unmatched: 3 }))).toMatch(/another field/);
  });

  it("groups only what there is, with the layer's own limit", () => {
    const groups = leftOutGroups(
      makePreviewCounts({ overLimit: 21, unusable: 2 }),
      "name_has_value",
      20,
    );
    expect(groups.map((group) => [group.outcome, group.count])).toEqual([
      ["over_limit", 21],
      ["unusable", 2],
    ]);
    expect(groups[0]?.help).toMatch(/at most 20 photos and files/);
  });
});

it("a report has the preview's groups (24 over the limit are not without a feature)", () => {
  const { counts } = makeImport({ counts: { added: 6, unmatched: 24, skipped: 1, waiting: 2 } });
  const left = { ...makePreviewCounts({ overLimit: 24, repeated: 1 }) };
  expect(reportGroups(counts, left, "name_has_value", 20).map((g) => [g.label, g.count])).toEqual([
    ["Added", 6],
    ["Not added yet", 2],
    ["Too many for one feature", 24],
    ["Twice in the zip", 1],
  ]);
});

describe("the part that matched", () => {
  const part = (path: string, value: string, way: ImportWay) => {
    const found = matchedPart(path, value, way);
    return found && [found.in, (found.in === "path" ? path : value).slice(found.start, found.end)];
  };
  it.each([
    ["north/a-12_1.JPG", "A-12", ["path", "a-12"]],
    ["A-12 (2).jpg", "A-12", ["path", "A-12"]],
    ["A-12/IMG_1.jpg", "A-12", ["path", "A-12"]],
    // The folder said it, not the number in the name.
    ["1/photo_1.jpg", "1", ["path", "1"]],
    ["A-123.jpg", "A-12", null],
  ])("%s for %s", (path, value, expected) => {
    expect(part(path, value, "name_has_value")).toEqual(expected);
  });
  it("is the folder, not a number in the name", () => {
    expect(matchedPart("1/photo_1.jpg", "1", "name_has_value")).toMatchObject({ start: 0, end: 1 });
  });
  it("is only ever a folder when the folders say it", () => {
    expect(part("site/17/17.jpg", "17", "folder_has_value")).toEqual(["path", "17"]);
    expect(matchedPart("site/17/17.jpg", "17", "folder_has_value")).toMatchObject({ start: 5 });
    expect(matchedPart("site/17.jpg", "17", "folder_has_value")).toBeNull();
  });
  it("takes only a real extension off", () => {
    expect(part("Tree 1.5", "Tree 1.5", "name_has_value")).toEqual(["path", "Tree 1.5"]);
    expect(part("Tree 1.5.jpg", "Tree 1.5", "name_has_value")).toEqual(["path", "Tree 1.5"]);
  });
  it("stands in the field when that holds the names", () => {
    expect(part("x/IMG_2.jpg", "img_1.jpg, img_2.jpg", "field_has_name")).toEqual([
      "value",
      "img_2.jpg",
    ]);
  });
});

describe("the list as CSV", () => {
  it.each(["=1+1", "+1", "-1.jpg", "@a", "\tx"])("makes %j harmless", (text) => {
    expect(csvCell(text).replace(/^"/, "")).toMatch(/^'/);
  });
  it("quotes and keeps the reason", () => {
    const file = { n: 1, size: 1, value: null, featureId: null, outcome: "unusable" as const };
    const csv = filesCsv([
      {
        label: "Can't be used",
        help: "General.",
        files: [
          { ...file, path: 'a "b", c.heic', problem: "Save it as JPEG." },
          { ...file, path: "=x.jpg", problem: null },
        ],
      },
    ]);
    expect(csv).toBe(
      '\uFEFFFile,Result,Reason,Value\r\n"a ""b"", c.heic",Can\'t be used,Save it as JPEG.,\r\n' +
        "'=x.jpg,Can't be used,General.,\r\n",
    );
  });
});

it("says what each import did", () => {
  expect(
    importLine(
      makeImport({
        status: "done",
        counts: { added: 912, skipped: 3, unmatched: 25 },
      }),
    ),
  ).toBe("912 photos and files were added. 3 did not need adding. 25 were left out.");
  expect(
    importLine(
      makeImport({
        status: "importing",
        counts: { toAdd: 100, added: 10, refused: 2, waiting: 88 },
      }),
    ),
  ).toBe("Adding: 12 of 100");
  expect(importLine(makeImport({ status: "failed" }))).toBe("Failed. Nothing was added.");
});

it("says what to do with a file that isn't a zip, is empty or too large", () => {
  expect(zipProblem({ name: "a.jpg", size: 5 }, 100)).toMatch(/Put the photos in one zip/);
  expect(zipProblem({ name: "a.zip", size: 0 }, 100)).toMatch(/is empty/);
  expect(zipProblem({ name: "a.ZIP", size: 101 }, 100)).toMatch(/several smaller zips/);
  expect(zipProblem({ name: "a.ZIP", size: 100 }, 100)).toBeNull();
});
