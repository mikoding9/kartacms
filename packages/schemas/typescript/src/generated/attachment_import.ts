// Generated from packages/schemas. Do not edit; run `pnpm codegen`.

/**
 * Payload of the second task of an import of photos: add the matched files of its zip to their features, by the rules of one file (D-187, D-190). Carries ids only (D-061).
 */
export interface AttachmentImportJob {
  /**
   * The id of the row in karta.jobs that records this run.
   */
  job_id: string;
  /**
   * The id of the row in karta.attachment_imports.
   */
  import_id: string;
}
