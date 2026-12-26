/** An error the admin API turns into `{ error, message, …details }` with a 4xx status. */
export class ApiError extends Error {
  constructor(
    readonly status: 400 | 403 | 404 | 409 | 410 | 412 | 413 | 415 | 422 | 428 | 429 | 503,
    readonly code: string,
    message: string,
    /** Extra fields of the response, such as the layers or roles concerned. */
    readonly details?: Record<string, unknown>,
  ) {
    super(message);
  }
}

/** What a person may not see is said to be missing, so a message names both (D-085). */
const maybeDeleted = "Someone may have deleted it.";

/** The message of `notThere`, for the routes that answer without an ApiError. */
export const notThereMessage = (thing: string) =>
  `This ${thing} doesn't exist, or you may not open it. ${maybeDeleted} Go back to the list.`;

/** The message of `notAChoice`. */
export const notAChoiceMessage = (thing: string) =>
  `The ${thing} you chose doesn't exist, or you may not use it. ${maybeDeleted} Reload the page and choose again.`;

/**
 * 404 `<thing>_not_found` for what the path names. The same answer for what is
 * gone and for what the person may not see; the id they sent is in `id`.
 */
export const notThere = (thing: string, id: string) =>
  new ApiError(404, `${thing}_not_found`, notThereMessage(thing), { id });

/** 422 `<thing>_not_found` for what the body names; as `notThere`. */
export const notAChoice = (thing: string, id: string | null) =>
  new ApiError(422, `${thing}_not_found`, notAChoiceMessage(thing), { id });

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

/** The 404 of a path that no route has. */
export const noSuchRoute = (prefix: string) =>
  errorJson("route_not_found", `No such route under ${prefix}.`);

/** An error body as every /api and /pub error has it (D-111): a stable code and a message. */
export function errorJson(
  error: string,
  message: string,
  details?: Record<string, unknown>,
): Record<string, unknown> & { error: string; message: string } {
  return { ...details, error, message };
}
