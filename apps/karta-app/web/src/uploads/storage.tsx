/** How much the person stores, where they add files (D-196). The server judges again. */
import useSWR from "swr";
import type { ApiError } from "../api/client.ts";
import type { MyStorage } from "../api/types.ts";
import { formatBytes } from "../fields/bytes.ts";

export const STORAGE_KEY = "/api/me/storage";

/** `storage` is undefined until it is known; `reload`, best effort, after a file has come or gone. */
export function useStorage(enabled = true) {
  const { data, mutate } = useSWR<MyStorage, ApiError>(enabled ? STORAGE_KEY : null);
  return { storage: data, reload: () => void mutate().catch(() => undefined) };
}

/** "30 days", "1 day": how long a file that no layer uses is kept (D-258); "" where for ever. */
export const keptFor = (storage: MyStorage | undefined): string =>
  storage?.unusedDays ? (storage.unusedDays === 1 ? "1 day" : `${storage.unusedDays} days`) : "";

/** "Files that no layer uses are deleted after 30 days.", or "" where they are kept. */
export const expiryText = (storage: MyStorage | undefined): string =>
  keptFor(storage) ? `Files that no layer uses are deleted after ${keptFor(storage)}.` : "";

/**
 * What keeping a file means, in one thought: "A kept file stays in Files › Uploads for
 * 30 days and counts towards your storage until then."
 */
export const keptFileText = (storage: MyStorage | undefined, whose: string): string =>
  keptFor(storage)
    ? `A kept file stays in Files › Uploads for ${keptFor(storage)} and counts towards ${whose} until then.`
    : `A kept file stays in Files › Uploads and goes on counting towards ${whose}.`;

/** What the person may still store, in bytes; Infinity without a limit. */
export const roomLeft = (storage: MyStorage | undefined): number =>
  storage && storage.limit !== null ? Math.max(storage.limit - storage.used, 0) : Infinity;

/** Why the file does not fit; null when it does. */
export function roomProblem(file: Pick<File, "name" | "size">, room: number): string | null {
  if (file.size <= room) return null;
  return `“${file.name}” is ${formatBytes(file.size)}, and you have ${formatBytes(room)} of storage left. Delete files you no longer need, then try again.`;
}

export function StorageLine({ storage }: { storage: MyStorage | undefined }) {
  if (!storage || storage.limit === null) return null;
  return (
    <p className="text-xs text-neutral-500">
      You use {formatBytes(storage.used)} of {formatBytes(storage.limit)}.
    </p>
  );
}
