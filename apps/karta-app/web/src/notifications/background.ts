/** Whether the background work runs (D-185): admins are warned on the Dashboard and in the bell. */
import type { BackgroundStatus } from "../api/types.ts";
import { can } from "../auth/can.ts";
import { useCurrentUser } from "../auth/RequireSession.tsx";
import { CHECK_MS, useCheckedSWR } from "./refetch.ts";

export const BACKGROUND_KEY = "/api/background";

/**
 * GET /api/background, for admins only. The bell is drawn twice and the Dashboard
 * asks too: together they send one request, and the next when the slow timer of
 * `useCheckedSWR` says so. What has stopped can't announce it, so no event tells (D-276).
 */
export function useBackgroundStatus() {
  const user = useCurrentUser();
  return useCheckedSWR<BackgroundStatus>(
    can(user, "administer") ? BACKGROUND_KEY : null,
    // Once it stands still, somebody waits for it to run again.
    { dedupingInterval: CHECK_MS - 1_000, watched: (s) => s.stalled || s.workerStalled },
  );
}
