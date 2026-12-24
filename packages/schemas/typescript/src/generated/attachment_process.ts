// Generated from packages/schemas. Do not edit; run `pnpm codegen`.

/**
 * Payload of the attachment task: look at one uploaded photo or PDF, and make the versions of a photo that people see, without metadata (D-187). Carries ids only (D-061).
 */
export interface AttachmentProcessJob {
  /**
   * The id of the row in karta.jobs that records this run.
   */
  job_id: string;
  /**
   * The id of the row in karta.attachments.
   */
  attachment_id: string;
}
