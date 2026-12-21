/** An error the admin API turns into `{ error, message, …details }` with a 4xx status. */
export class ApiError extends Error {
  constructor(
    readonly status: 400 | 403 | 404 | 409 | 410 | 413 | 415 | 422 | 503,
    readonly code: string,
    message: string,
    /** Extra fields of the response, such as the layers or roles concerned. */
    readonly details?: Record<string, unknown>,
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
    return c.json({ ...error.details, error: error.code, message: error.message }, error.status);
  }
  throw error;
}
