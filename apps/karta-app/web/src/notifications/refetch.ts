/**
 * When the panel asks the server again (D-276): soon after an event, once for all who
 * show the same, and on a slow timer for what no event tells.
 */
import { useEffect, useRef, useState } from "react";
import useSWR, { type ScopedMutator, type SWRResponse, useSWRConfig } from "swr";
import type { ApiError } from "../api/client.ts";
import { useJobEventsLive } from "./events.ts";

/** How long job events are gathered before one refetch. */
export const EVENT_REFETCH_MS = 500;
/** The timer while job events reach the tab: a safety net, and for what they don't tell. */
export const SAFETY_POLL_MS = 5 * 60_000;
/** The timer without them. */
export const CHECK_MS = 60_000;

/** The keys that are about to be asked for, by SWR cache (its `mutate`). */
const waiting = new WeakMap<ScopedMutator, Set<string>>();

/** Asks for `key` again in a moment: many events, and many who show it, make one request. */
export function refetchSoon(mutate: ScopedMutator, key: string, delay = EVENT_REFETCH_MS): void {
  const keys = waiting.get(mutate) ?? new Set();
  waiting.set(mutate, keys);
  if (keys.has(key)) return;
  keys.add(key);
  setTimeout(() => {
    keys.delete(key);
    // Fails only when the cache itself is gone, and everyone who showed the key with it.
    mutate(key).catch(() => {});
  }, delay);
}

/** When each checked key was last answered, by SWR cache. */
const answered = new WeakMap<ScopedMutator, Map<string, number>>();

/**
 * useSWR for what events tell only in part, or not at all. It asks every minute without
 * job events, as it always did, and every five minutes with them. `refreshIfOld` asks
 * again unless the last answer is less than a minute old: for when somebody looks. That
 * is also done when the stream comes back, as no timer runs in a hidden tab.
 * `watched`: an answer that somebody waits to see change is asked for every minute.
 */
export function useCheckedSWR<T>(
  key: string | null,
  { dedupingInterval, watched }: { dedupingInterval?: number; watched?: (data: T) => boolean } = {},
): SWRResponse<T, ApiError> & { refreshIfOld: () => void } {
  const { mutate } = useSWRConfig();
  const live = useJobEventsLive();
  const [hurry, setHurry] = useState(false);
  const result = useSWR<T, ApiError>(key, {
    refreshInterval: live && !hurry ? SAFETY_POLL_MS : CHECK_MS,
    ...(dedupingInterval === undefined ? {} : { dedupingInterval }),
    onSuccess: (_data, answeredKey) => {
      const times = answered.get(mutate) ?? new Map<string, number>();
      answered.set(mutate, times.set(answeredKey, Date.now()));
    },
  });
  const { data } = result;
  const wanted = data !== undefined && watched?.(data) === true;
  useEffect(() => setHurry(wanted), [wanted]);
  const refreshIfOld = () => {
    const at = key === null ? undefined : answered.get(mutate)?.get(key);
    // Without an answer yet, one is on its way, or SWR tries again by itself.
    if (key !== null && at !== undefined && Date.now() - at >= CHECK_MS) refetchSoon(mutate, key);
  };
  const latest = useRef(refreshIfOld);
  latest.current = refreshIfOld;
  useEffect(() => {
    if (live) latest.current();
  }, [live]);
  return {
    data,
    get error() {
      return result.error;
    },
    get isLoading() {
      return result.isLoading;
    },
    get isValidating() {
      return result.isValidating;
    },
    mutate: result.mutate,
    refreshIfOld,
  };
}
