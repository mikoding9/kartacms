// Generated from packages/schemas/jobs. Do not edit; run `pnpm codegen`.

/**
 * Payload of the task that deletes tiles from the tile cache (D-076). With a layer, it purges that layer; without one, it is the sweep over all layers, which also removes tiles of deleted layers. Purging only reclaims space: it is never needed for correctness (rule 4).
 */
export interface TileCachePurgeJob {
  /**
   * The id of the row in karta.jobs that records this run.
   */
  job_id: string;
  /**
   * The layer to purge. Absent for the sweep over all layers.
   */
  layer_id?: string;
  /**
   * stale: tiles of old revisions, tiles past the layer's maximum age, and all tiles of a layer that is not cached or no longer exists. all: every tile of the layer (emptying its cache); needs layer_id.
   */
  scope?: "stale" | "all";
}
