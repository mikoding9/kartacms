// Generated from packages/schemas/jobs. Do not edit; run `pnpm codegen`.

/**
 * Payload of the glyph build task: turn one uploaded font into glyph PBFs with build_pbf_glyphs, under a new storage key, and record its name and build on the font (D-064). Carries ids only (D-061).
 */
export interface GlyphBuildJob {
  /**
   * The id of the row in karta.jobs that records this run.
   */
  job_id: string;
  /**
   * The id of the row in karta.fonts to build.
   */
  font_id: string;
}
