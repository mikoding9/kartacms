/** How much the person stores, where they add files (D-196). The server judges again. */
import useSWR from "swr";
import { Link } from "wouter";
import type { ApiError } from "../api/client.ts";
import type { MyStorage } from "../api/types.ts";
import { can } from "../auth/can.ts";
import { useCurrentUser } from "../auth/RequireSession.tsx";
import { formatBytes } from "../fields/bytes.ts";

export const STORAGE_KEY = "/api/me/storage";

/** From this share of the installation's limit an admin is shown the way to make room. */
export const NEARLY_FULL = 0.9;

/** Whether the person is an admin: for the words of a refusal, and the way to make room. */
const useIsAdmin = (): boolean => can(useCurrentUser(), "administer");

/**
 * `storage` is undefined until it is known. `reload`, best effort, after a file has come or
 * gone. `fresh` asks again and answers what is true now: for the check when a file is chosen,
 * so that a page left open judges by no old number. The figures are also read again when
 * the window gets the focus back. `admin`: for the words of a refusal.
 */
export function useStorage(enabled = true) {
  const { data, mutate } = useSWR<MyStorage, ApiError>(enabled ? STORAGE_KEY : null, {
    revalidateOnFocus: true,
  });
  const admin = useIsAdmin();
  return {
    storage: data,
    admin,
    reload: () => void mutate().catch(() => undefined),
    fresh: async (): Promise<MyStorage | undefined> =>
      (await mutate().catch(() => undefined)) ?? data,
  };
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

/** Whether any limit holds for the person, their own or the installation's. */
export const hasLimit = (storage: MyStorage | undefined): boolean => roomLeft(storage) !== Infinity;

/**
 * Why the file does not fit; null when it does. As the server asks: the person's own limit
 * first, and the installation's only when that one passes (D-263), so both name the same.
 *
 * `pending`: bytes that wait to be sent and don't count yet. `shrunk`: for a picture. `admin`: an admin can make room
 * in the installation themselves; anyone else can ask one, or delete files of their own.
 */
export function roomProblem(
  file: Pick<File, "name" | "size">,
  storage: MyStorage | undefined,
  {
    pending = 0,
    admin = false,
    shrunk = false,
  }: { pending?: number; admin?: boolean; shrunk?: boolean } = {},
): string | null {
  // `shrunk`: the size is of what is sent, a smaller picture, not of the file as chosen.
  const is = shrunk
    ? `“${file.name}” takes ${formatBytes(file.size)} once made smaller`
    : `“${file.name}” is ${formatBytes(file.size)}`;
  const own = Math.max(ownLeft(storage) - pending, 0);
  if (file.size > own) {
    return `${is}, and you have ${formatBytes(own)} left of your ${formatBytes(storage?.limit ?? 0)}. Delete files you no longer need, then try again.`;
  }
  const all = Math.max(installationLeft(storage) - pending, 0);
  if (file.size <= all) return null;
  const left =
    all > 0
      ? `the installation has ${formatBytes(all)} left of its ${formatBytes(storage?.installation?.limit ?? 0)}`
      : "the installation is full";
  const way = admin
    ? "Delete files that are no longer needed."
    : storage && storage.used > 0
      ? "Ask an admin to make room, or delete files of yours that are no longer needed."
      : "Ask an admin to make room.";
  return `${is}, and ${left}. ${way}`;
}

/**
 * What the person uses of their limit, and everyone together of the installation's (D-263).
 * Short on purpose: what to do about a full one is said by the refusal, once.
 */
export function StorageLine({ storage }: { storage: MyStorage | undefined }) {
  const admin = useIsAdmin();
  if (!storage || (storage.limit === null && !storage.installation)) return null;
  const { installation } = storage;
  // An admin can make room for everyone: the way there, once it is nearly needed.
  const tight = installation && installation.used >= installation.limit * NEARLY_FULL;
  return (
    <p className="text-xs text-neutral-500">
      {storage.limit !== null && (
        <>
          You use {formatBytes(storage.used)} of {formatBytes(storage.limit)}.
        </>
      )}
      {storage.limit !== null && installation && " "}
      {installation &&
        `The installation uses ${formatBytes(installation.used)} of ${formatBytes(installation.limit)}.`}
      {admin && tight && (
        <>
          {" "}
          <Link href="/files/uploads?unused=true" className="link-inline">
            Files that no layer uses
          </Link>
        </>
      )}
    </p>
  );
}
