// Generated from packages/schemas/jobs. Do not edit; run `pnpm codegen`.

/**
 * Payload of the vector ingest task: load an uploaded file into new tables in the data schema and register each as a layer (D-048, D-049, D-059). Carries ids only; the worker reads the upload's key, name and type from the database (D-061).
 */
export interface VectorIngestJob {
  /**
   * The id of the row in karta.jobs that records this run.
   */
  job_id: string;
  /**
   * The id of the row in karta.uploads to load.
   */
  upload_id: string;
  /**
   * Reserved for re-ingest (a later milestone): the layer whose data the upload replaces. Absent for a new upload.
   */
  layer_id?: string;
}
