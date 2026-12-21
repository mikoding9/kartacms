import { ApiError } from "../errors.js";

export type RegistryStatus = 400 | 404 | 409 | 422;

/** An error the admin API turns into a 4xx response with a stable code. */
export class RegistryError extends ApiError {
  constructor(status: RegistryStatus, code: string, message: string) {
    super(status, code, message);
  }
}
