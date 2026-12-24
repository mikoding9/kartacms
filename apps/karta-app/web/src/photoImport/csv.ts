/** The files an import leaves out, as a table to work through in a spreadsheet (D-190). */
import { api } from "../api/client.ts";
import { type Choice, filesKey } from "./api.ts";
import type { Group } from "./texts.ts";
import type { ImportFile } from "./types.ts";

/** As many as a zip can have: a group comes whole, of one moment. */
const PAGE = 10_000;

/** A name that starts like a formula would be run by a spreadsheet: an apostrophe makes it text. */
export function csvCell(value: string | number | null): string {
  const text = value === null ? "" : String(value);
  const safe = /^[=+\-@\t\r]/.test(text) ? `'${text}` : text;
  return /[",\r\n]/.test(safe) ? `"${safe.replaceAll('"', '""')}"` : safe;
}

export function filesCsv(groups: { label: string; help?: string; files: ImportFile[] }[]): string {
  const rows = [
    ["File", "Result", "Reason", "Value"],
    ...groups.flatMap(({ label, help, files }) =>
      files.map((file) => [file.path, label, file.problem ?? help ?? "", file.value]),
    ),
  ];
  // The mark at the start makes Excel read it as UTF-8.
  return `\uFEFF${rows.map((row) => `${row.map(csvCell).join(",")}\r\n`).join("")}`;
}

/** Every file of these groups, page by page. */
export async function loadGroups(
  layerId: string,
  importId: string,
  choice: Choice,
  groups: Group[],
): Promise<(Group & { files: ImportFile[] })[]> {
  const loaded = [];
  for (const group of groups) {
    const files: ImportFile[] = [];
    for (;;) {
      const page = await api<{ files: ImportFile[]; total: number }>(
        filesKey(layerId, importId, choice, group.outcome, files.length, PAGE),
      );
      files.push(...page.files);
      if (page.files.length === 0 || files.length >= page.total) break;
    }
    loaded.push({ ...group, files });
  }
  return loaded;
}

export function saveCsv(text: string, filename: string): void {
  const url = URL.createObjectURL(new Blob([text], { type: "text/csv;charset=utf-8" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  link.click();
  // Some browsers read it after the click.
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}
