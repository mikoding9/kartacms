/** For integration tests: what the worker writes of a zip of photos (D-190). */
import type { TestDatabase } from "./pg.js";

/** The names of a file, as the worker's import_names.py makes them; all its folders count. */
export function importNames(path: string): {
  values: string[];
  folders: string[];
  files: string[];
} {
  const written = (name: string) => name.normalize("NFC").trim();
  const folders = path.split("/").map(written);
  const name = folders.pop() ?? "";
  const stem = name.replace(/(?<=.)\.(?![0-9]+$)[A-Za-z0-9]{1,5}$/, "").trim();
  const values = [stem, stem.replace(/(?:[_\- ][0-9]{1,3}| ?\([0-9]{1,3}\))$/, "")];
  const some = (names: string[]) => [...new Set(names)].filter(Boolean);
  return { values: some(values), folders: some(folders.reverse()), files: [name] };
}

export async function importFile(
  testDb: TestDatabase,
  importId: string,
  n: number,
  path: string,
  { content = path, unusable = false }: { content?: string; unusable?: boolean } = {},
): Promise<void> {
  const names = unusable ? { values: [], folders: [], files: [] } : importNames(path);
  await testDb.query(
    "karta_worker",
    `insert into karta.attachment_import_files
       (import_id, n, path, size, content_hash, value_names, folder_names, file_names, status, problem)
     values ($1, $2, $3, 100, $4, $5, $6, $7, $8::karta.attachment_import_file_status, $9)`,
    [
      importId,
      n,
      path,
      unusable ? null : content,
      names.values,
      names.folders,
      names.files,
      unusable ? "unusable" : "found",
      unusable ? "Karta can't show this kind of file." : null,
    ],
  );
}
