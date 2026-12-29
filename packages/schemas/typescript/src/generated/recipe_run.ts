// Generated from packages/schemas. Do not edit; run `pnpm codegen`.

/**
 * Payload of the task that makes a layer from other layers (D-253). Without layer_id it makes a new layer, its starting style, the team's permissions and the row in karta.recipes; with layer_id it swaps new data into that layer, in the transaction that completes the job. The worker checks again there that every source exists and has no row rule.
 */
export interface RecipeRunJob {
  /**
   * The id of the row in karta.jobs that records this run.
   */
  job_id: string;
  /**
   * The recipe, as recipes/recipe.schema.json defines it. karta-app validates it before queuing; the worker refuses anything else.
   */
  recipe: {
    [k: string]: unknown;
  };
  /**
   * The made layer whose data is made again. Absent: a new layer.
   */
  layer_id?: string;
  /**
   * A new layer: its title.
   */
  title?: string;
  /**
   * A new layer: the team that gets read, export and manage on it (D-169). Absent: admins only.
   */
  team_id?: string;
  /**
   * The person whose rights the run uses and whose storage the result counts for.
   */
  owner_id: string;
  /**
   * A new layer: make it again when a source changes.
   */
  follow?: boolean;
  /**
   * The most the result may take, from the person's storage limit (D-196) or the installation's (D-263), whichever leaves less. Absent: no limit.
   */
  max_bytes?: number;
  /**
   * Whose limit max_bytes comes from, so that a result that is too large says which one was in the way. Absent: the person's.
   */
  max_bytes_of?: "installation";
}
