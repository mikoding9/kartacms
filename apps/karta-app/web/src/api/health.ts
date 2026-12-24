/**
 * GET /api/health, which needs no session: the sign-in page and the Users page
 * read `email` from it to know whether the server sends links by email (D-120),
 * and `sso` to offer single sign-on (D-137).
 */
import useSWR from "swr";
import type { ApiError } from "./client.ts";
import type { HealthJson, SsoProvider } from "./types.ts";

export const HEALTH_KEY = "/api/health";

export function useHealth() {
  return useSWR<HealthJson, ApiError>(HEALTH_KEY);
}

/** True or false once health has answered; undefined while loading or when it failed. */
export function useEmailEnabled(): boolean | undefined {
  const { data } = useHealth();
  return typeof data?.email === "boolean" ? data.email : undefined;
}

/** The single sign-on provider, or null when off; undefined while loading or when it failed. */
export function useSso(): SsoProvider | null | undefined {
  const { data } = useHealth();
  if (!data) return undefined;
  return data.sso ?? null;
}

/** The public catalogue, for the sign-in page's link (D-148); null when off or unknown. */
export function usePublicCatalogue(): { title: string | null } | null {
  const { data } = useHealth();
  return data?.catalogue ?? null;
}
