/** Whether the background work runs (D-185): admins are warned on the Dashboard and in the bell. */
import useSWR from "swr";
import type { ApiError } from "../api/client.ts";
import type { BackgroundStatus } from "../api/types.ts";
import { can } from "../auth/can.ts";
import { useCurrentUser } from "../auth/RequireSession.tsx";

export const BACKGROUND_KEY = "/api/background";
const REFRESH_MS = 60_000;

/**
 * GET /api/background, for admins only. The bell is drawn twice and the Dashboard
 * asks too: together they send one request a minute, focus included.
 */
export function useBackgroundStatus(): BackgroundStatus | undefined {
  const user = useCurrentUser();
  const { data } = useSWR<BackgroundStatus, ApiError>(
    can(user, "administer") ? BACKGROUND_KEY : null,
    { refreshInterval: REFRESH_MS, dedupingInterval: REFRESH_MS - 1_000 },
  );
  return data;
}
