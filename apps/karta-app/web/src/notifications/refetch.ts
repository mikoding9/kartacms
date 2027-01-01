/**
 * When the panel asks the server again (D-276): soon after an event, once for all who
 * show the same, and on a slow timer in case one was lost.
 */
import { useEffect, useRef } from "react";
import useSWR, { type ScopedMutator, type SWRResponse, useSWRConfig } from "swr";
import type { ApiError } from "../api/client.ts";
import { type NoticeKind, useJobEventsLive, useNotice } from "./events.ts";

/** How long job events are gathered before one refetch. */
export const EVENT_REFETCH_MS = 500;
/** The timer while events reach the tab: a safety net. */
export const SAFETY_POLL_MS = 5 * 60_000;
/** The timer without them. */
export const CHECK_MS = 60_000;

/** The keys that are about to be asked for, by SWR cache (its `mutate`). */
const waiting = new WeakMap<ScopedMutator, Set<string>>();

/** Asks for `key` again in a moment: many events, and many who show it, make one request. */
export function refetchSoon(mutate: ScopedMutator, key: string): void {
  const keys = waiting.get(mutate) ?? new Set();
  waiting.set(mutate, keys);
  if (keys.has(key)) return;
  keys.add(key);
  setTimeout(() => {
    keys.delete(key);
    // Fails only when the cache itself is gone, and everyone who showed the key with it.
    mutate(key).catch(() => {});
  }, EVENT_REFETCH_MS);
}

/** When each checked key was last answered, by SWR cache. */
const answered = new WeakMap<ScopedMutator, Map<string, number>>();

/**
 * useSWR for the bell's lists that no job tells of. The server says when one may have
 * changed (D-278); a timer of five minutes is the safety net, and of a minute without the
 * stream. `refreshIfOld` asks again unless the last answer is less than a minute old: for
 * when somebody looks. That is also done when the stream comes back, as no timer runs in
 * a hidden tab.
 */
export function useCheckedSWR<T>(
  key: string | null,
  kind: NoticeKind,
  { dedupingInterval }: { dedupingInterval?: number } = {},
): SWRResponse<T, ApiError> & { refreshIfOld: () => void } {
  const { mutate } = useSWRConfig();
  const live = useJobEventsLive();
  const result = useSWR<T, ApiError>(key, {
    refreshInterval: live ? SAFETY_POLL_MS : CHECK_MS,
    ...(dedupingInterval === undefined ? {} : { dedupingInterval }),
    onSuccess: (_data, answeredKey) => {
      const times = answered.get(mutate) ?? new Map<string, number>();
      answered.set(mutate, times.set(answeredKey, Date.now()));
    },
  });
  useNotice(kind, () => {
    if (key !== null) refetchSoon(mutate, key);
  });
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
    get data() {
      return result.data;
    },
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
