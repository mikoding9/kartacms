// Generated from packages/schemas. Do not edit; run `pnpm codegen`.

/**
 * Payload of the first task of an import of photos: list what is in its zip, with each file's fingerprint and the names a field may give it (D-190). Carries ids only (D-061).
 */
export interface AttachmentImportReadJob {
  /**
   * The id of the row in karta.jobs that records this run.
   */
  job_id: string;
  /**
   * The id of the row in karta.attachment_imports.
   */
  import_id: string;
}
