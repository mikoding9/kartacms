// Generated from packages/schemas/jobs. Do not edit; run `pnpm codegen`.

/**
 * Payload of the sprite build task: build the 1x and 2x sprite sheets of one sprite set from its current icons with spreet, under a new storage key, and record the build on the set (D-063). Carries ids only (D-061).
 */
export interface SpriteBuildJob {
  /**
   * The id of the row in karta.jobs that records this run.
   */
  job_id: string;
  /**
   * The id of the row in karta.sprite_sets to build.
   */
  sprite_set_id: string;
}
