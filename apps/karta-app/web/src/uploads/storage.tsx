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

/** What is left of the person's own limit, in bytes; Infinity without one. */
const ownLeft = (storage: MyStorage | undefined): number =>
  storage && storage.limit !== null ? Math.max(storage.limit - storage.used, 0) : Infinity;

/** What is left of the whole installation's limit (D-263); Infinity without one. */
const installationLeft = (storage: MyStorage | undefined): number =>
  storage?.installation
    ? Math.max(storage.installation.limit - storage.installation.used, 0)
    : Infinity;

/** What the person may still store, in bytes: the smaller of the two; Infinity without a limit. */
export const roomLeft = (storage: MyStorage | undefined): number =>
  Math.min(ownLeft(storage), installationLeft(storage));

/** Whether it is the installation that has less room left than the person. */
export const installationIsTighter = (storage: MyStorage | undefined): boolean =>
  installationLeft(storage) < ownLeft(storage);

/** Why the file does not fit; null when it does. `installation`: it is that limit which is in the way. */
export function roomProblem(
  file: Pick<File, "name" | "size">,
  room: number,
  installation = false,
): string | null {
  if (file.size <= room) return null;
  return installation
    ? `“${file.name}” is ${formatBytes(file.size)}, and the whole installation has ${formatBytes(room)} of storage left. Deleting files that are no longer needed makes room.`
    : `“${file.name}” is ${formatBytes(file.size)}, and you have ${formatBytes(room)} of storage left. Delete files you no longer need, then try again.`;
}

/** What the person uses of their limit, and everyone together of the installation's (D-263). */
export function StorageLine({ storage }: { storage: MyStorage | undefined }) {
  if (!storage || (storage.limit === null && !storage.installation)) return null;
  const { installation } = storage;
  return (
    <p className="text-xs text-neutral-500">
      {storage.limit !== null && (
        <>
          You use {formatBytes(storage.used)} of {formatBytes(storage.limit)}.
        </>
      )}
      {storage.limit !== null && installation && " "}
      {installation &&
        (installation.used >= installation.limit
          ? `The installation is full: it uses ${formatBytes(installation.used)} of ${formatBytes(installation.limit)}. Deleting files that are no longer needed makes room.`
          : `The installation uses ${formatBytes(installation.used)} of ${formatBytes(installation.limit)}.`)}
    </p>
  );
}
