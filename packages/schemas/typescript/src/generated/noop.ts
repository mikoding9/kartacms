// Generated from packages/schemas/jobs. Do not edit; run `pnpm codegen`.

/**
 * Payload of the no-op task. It proves that karta-app can enqueue a job and karta-worker can run it.
 */
export interface NoopJob {
  /**
   * The id of the row in karta.jobs that records this run.
   */
  job_id: string;
  /**
   * Echoed back in the job result.
   */
  message?: string;
}
