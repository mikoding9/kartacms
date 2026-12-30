/**
 * The admin session: who is signed in (SWR on /api/me), and signing in and out.
 * The session cookie is HttpOnly; the panel only ever learns about it through
 * /api/me and the 401s of other /api calls (see `onUnauthorized`).
 */
import { useCallback } from "react";
import useSWR, { useSWRConfig } from "swr";
import { useLocation } from "wouter";
import { ApiError, api, statusMessage } from "../api/client.ts";
import type { CurrentUser } from "../api/types.ts";
import { APP_NAME } from "../brand/name.ts";
import { forgetLastMap } from "../maps/lastMap.ts";

/** SWR key of the current user. Its data is `null` when nobody is signed in. */
export const SESSION_KEY = "/api/me";

/**
 * /api/me answers 401 when nobody is signed in; that is an answer, not an error,
 * and must not fire the client's "session ended" listeners (the login page asks too).
 */
async function fetchCurrentUser(): Promise<CurrentUser | null> {
  let response: Response;
  try {
    response = await fetch(SESSION_KEY, {
      credentials: "same-origin",
      headers: { accept: "application/json" },
    });
  } catch {
    throw new ApiError(0, "network", `${APP_NAME} cannot be reached. Check your connection.`);
  }
  if (response.status === 401) return null;
  if (!response.ok) {
    const { status } = response;
    throw new ApiError(status, `http_${status}`, statusMessage(status));
  }
  const body = (await response.json()) as { user: CurrentUser };
  return body.user;
}

/**
 * Only a same-origin path is a valid place to return to after login; anything
 * else (`//host`, `/\host`, `https://…`) falls back to the home screen.
 */
export function safeNextPath(next: string | null | undefined): string {
  if (!next?.startsWith("/")) return "/";
  if (next.startsWith("//") || next.startsWith("/\\")) return "/";
  // biome-ignore lint/suspicious/noControlCharactersInRegex: rejecting control characters is the point
  if (/[\u0000-\u001f\\]/.test(next)) return "/";
  if (next === "/login" || next.startsWith("/login?") || next.startsWith("/login/")) return "/";
  return next;
}

/** What the sign-in page says first: `?notice=` of /login. */
export type LoginNotice = "password-set" | "password-changed";

/** `/login?next=<path>` for the given path (and search, without "?"), with a notice to show there. */
export function loginPath(path?: string, search?: string, notice?: LoginNotice): string {
  const params: string[] = [];
  if (path && path !== "/") {
    params.push(`next=${encodeURIComponent(search ? `${path}?${search}` : path)}`);
  }
  if (notice) params.push(`notice=${notice}`);
  return params.length > 0 ? `/login?${params.join("&")}` : "/login";
}

export interface Session {
  /** `undefined` while loading, `null` when signed out. */
  user: CurrentUser | null | undefined;
  isLoading: boolean;
  /** A failure to ask (network, 5xx), not "signed out". */
  error: ApiError | undefined;
  /** Throws ApiError on failure; on success the user is loaded before it resolves. */
  signIn: (email: string, password: string) => Promise<void>;
  /** Signs out on the server, forgets all cached data and goes to /login. */
  signOut: () => Promise<void>;
  /** Forgets all cached data and goes to `to` (default /login), without calling the server. */
  endSession: (to?: string) => void;
  retry: () => void;
}

export function useSession(): Session {
  const { data, error, isLoading, mutate: mutateUser } = useSWR(SESSION_KEY, fetchCurrentUser);
  const { mutate } = useSWRConfig();
  const [, navigate] = useLocation();

  const endSession = useCallback(
    (to = "/login") => {
      // Navigate and clear in the same tick so React renders both together.
      navigate(to, { replace: true });
      void mutate(() => true, undefined, { revalidate: false });
      void mutate(SESSION_KEY, null, { revalidate: false });
    },
    [mutate, navigate],
  );

  const signIn = useCallback(
    async (email: string, password: string) => {
      await api("/api/auth/sign-in/email", { method: "POST", body: { email, password } });
      await mutate(SESSION_KEY);
    },
    [mutate],
  );

  const signOut = useCallback(async () => {
    await api("/api/auth/sign-out", { method: "POST", body: {} });
    forgetLastMap();
    endSession("/login");
  }, [endSession]);

  return {
    user: data,
    isLoading,
    error: error as ApiError | undefined,
    signIn,
    signOut,
    endSession,
    retry: () => void mutateUser(),
  };
}
