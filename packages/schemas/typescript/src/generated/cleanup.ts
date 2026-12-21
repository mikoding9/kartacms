// Generated from packages/schemas/jobs. Do not edit; run `pnpm codegen`.

/**
 * Payload recorded for a run of the scheduled cleanup (D-081). It deletes superseded builds and files under builds/ that have no build row, once they are older than the grace period. The worker starts it on a schedule and records its own job row; karta-app never enqueues it.
 */
export interface CleanupJob {
  /**
   * The id of the row in karta.jobs that records this run.
   */
  job_id: string;
}
