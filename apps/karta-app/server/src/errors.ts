/** An error the admin API turns into `{ error, message }` with a 4xx status. */
export class ApiError extends Error {
  constructor(
    readonly status: 400 | 404 | 409 | 413 | 415 | 422 | 503,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

/** Shared `onError` for /api route groups: ApiError → its JSON; anything else → rethrown. */
export function apiErrorResponse(
  error: Error,
  c: { json: (body: unknown, status: ApiError["status"]) => Response },
): Response {
  if (error instanceof ApiError) {
    return c.json({ error: error.code, message: error.message }, error.status);
  }
  throw error;
}
