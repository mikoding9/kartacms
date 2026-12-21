// Generated from packages/schemas/jobs. Do not edit; run `pnpm codegen`.

/**
 * Payload of the task that drops the table of a deleted upload layer (D-049). The layer row is already gone, so the table is named here; the worker drops it only if it is in the data schema.
 */
export interface DropUploadedTableJob {
  /**
   * The id of the row in karta.jobs that records this run.
   */
  job_id: string;
  /**
   * Name of the table in the data schema, unquoted.
   */
  table: string;
}
