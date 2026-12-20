/** An error the admin API turns into a 4xx response with a stable code. */
export class RegistryError extends Error {
  constructor(
    readonly status: 400 | 404 | 409 | 422,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}
