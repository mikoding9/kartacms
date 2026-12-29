/**
 * The one way the admin panel talks to /api: same-origin JSON with the session
 * cookie. Errors become ApiError with the server's stable `error` code.
 */
import { APP_NAME } from "../brand/name.ts";

export class ApiError extends Error {
  constructor(
    readonly status: number,
    /** The server's error code, e.g. "primary_key_missing"; "network" when unreachable. */
    readonly code: string,
    message: string,
    /** The rest of the error body, e.g. `teams` of `row_rules_present` or `errors` of `invalid_row_rule`. */
    readonly details: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = "ApiError";
  }
}

/**
 * What an error answer without a message of its own means: a proxy's page, or a
 * failure the server didn't expect.
 */
export function statusMessage(status: number): string {
  if (status >= 500) {
    return "Something went wrong on the server. Try again in a moment. If it goes on, tell whoever runs this server.";
  }
  if (status === 413) return "This is too large for the server. Make it smaller and try again.";
  if (status === 429) return "The server is getting too many requests. Try again in a minute.";
  return `The server refused this (${status}). Reload the page and try again.`;
}

/** For an answer that came without its data, below a title that says what is missing. */
export const NO_DATA = "The server's answer could not be read. Reload the page.";

/** `path`: the call that was answered 401. */
type UnauthorizedListener = (path: string) => void;

/** With a session that is gone, this answers 401 as any other call does (D-259). */
export const CHANGE_PASSWORD_PATH = "/api/auth/change-password";
const unauthorizedListeners = new Set<UnauthorizedListener>();

/** Called whenever /api answers 401 (the session ended). Returns an unsubscribe function. */
export function onUnauthorized(listener: UnauthorizedListener): () => void {
  unauthorizedListeners.add(listener);
  return () => unauthorizedListeners.delete(listener);
}

export interface ApiRequest {
  method?: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  /**
   * Sent as JSON; as multipart/form-data when it is a FormData; as raw bytes with
   * the Blob's own type when it is a Blob (a thumbnail, D-123).
   */
  body?: unknown;
  /** Extra request headers, e.g. `If-Match` for a feature edit (D-125). */
  headers?: Record<string, string>;
  signal?: AbortSignal;
}

export async function api<T>(path: string, request: ApiRequest = {}): Promise<T> {
  let response: Response;
  const isForm = typeof FormData !== "undefined" && request.body instanceof FormData;
  const isBlob = typeof Blob !== "undefined" && request.body instanceof Blob;
  const hasJson = request.body !== undefined && !isForm && !isBlob;
  try {
    response = await fetch(path, {
      method: request.method ?? "GET",
      credentials: "same-origin",
      // A FormData body sets its own multipart content type with the boundary.
      headers: {
        accept: "application/json",
        ...(hasJson ? { "content-type": "application/json" } : {}),
        ...(isBlob ? { "content-type": (request.body as Blob).type } : {}),
        ...request.headers,
      },
      ...(isForm || isBlob
        ? { body: request.body as FormData | Blob }
        : hasJson
          ? { body: JSON.stringify(request.body) }
          : {}),
      ...(request.signal ? { signal: request.signal } : {}),
    });
  } catch (error) {
    if (error instanceof DOMException && error.name === "AbortError") throw error;
    throw new ApiError(0, "network", `${APP_NAME} cannot be reached. Check your connection.`);
  }

  if (response.status === 204) return undefined as T;
  const text = await response.text();
  let data: unknown;
  try {
    data = text ? JSON.parse(text) : undefined;
  } catch {
    data = undefined;
  }

  if (!response.ok) {
    const body = (data ?? {}) as { error?: unknown; code?: unknown; message?: unknown };
    const code =
      typeof body.error === "string"
        ? body.error
        : typeof body.code === "string"
          ? body.code.toLowerCase()
          : `http_${response.status}`;
    const message =
      typeof body.message === "string" ? body.message : statusMessage(response.status);
    // Sign-in failures are 401 too, but they are not a lost session. Changing a
    // password needs one: another browser may have changed it meanwhile.
    if (
      response.status === 401 &&
      (!path.startsWith("/api/auth/") || path === CHANGE_PASSWORD_PATH)
    ) {
      for (const listener of unauthorizedListeners) listener(path);
    }
    const details =
      typeof data === "object" && data !== null && !Array.isArray(data)
        ? (data as Record<string, unknown>)
        : {};
    throw new ApiError(response.status, code, message, details);
  }
  return data as T;
}

/** SWR fetcher for GET requests. */
export const fetcher = <T>(path: string) => api<T>(path);
