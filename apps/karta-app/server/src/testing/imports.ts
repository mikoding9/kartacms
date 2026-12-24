/** For integration tests: what the worker writes of a zip of photos (D-190). */
import type { TestDatabase } from "./pg.js";

/** The names of a file, as the worker's import_names.py makes them; all its folders count. */
export function importNames(path: string): { values: string[]; files: string[] } {
  const written = (name: string) => name.normalize("NFC").toLowerCase().trim();
  const folders = path.split("/");
  const name = (folders.pop() ?? "").trim();
  const dot = name.lastIndexOf(".");
  const stem = (dot > 0 ? name.slice(0, dot) : name).trim();
  const values = [
    stem,
    stem.replace(/(?:[_\- ][0-9]{1,3}| ?\([0-9]{1,3}\))$/, ""),
    ...folders.reverse(),
  ].map(written);
  return { values: [...new Set(values)].filter(Boolean), files: [written(name)] };
}

export async function importFile(
  testDb: TestDatabase,
  importId: string,
  n: number,
  path: string,
  { content = path, unusable = false }: { content?: string; unusable?: boolean } = {},
): Promise<void> {
  const names = unusable ? { values: [], files: [] } : importNames(path);
  await testDb.query(
    "karta_worker",
    `insert into karta.attachment_import_files
       (import_id, n, path, size, content_hash, value_names, file_names, status, problem)
     values ($1, $2, $3, 100, $4, $5, $6, $7::karta.attachment_import_file_status, $8)`,
    [
      importId,
      n,
      path,
      unusable ? null : content,
      names.values,
      names.files,
      unusable ? "unusable" : "found",
      unusable ? "Karta can't show this kind of file." : null,
    ],
  );
}
