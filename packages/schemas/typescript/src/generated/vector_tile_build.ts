// Generated from packages/schemas/jobs. Do not edit; run `pnpm codegen`.

/**
 * Payload of the task that publishes a vector layer as PMTiles (D-078). The worker exports the layer's registered attributes in EPSG:4326, runs tippecanoe with the fixed preset, uploads the file under a new key, and in the transaction that completes the job inserts the build, points the layer at it, sets its mode to published and supersedes the previous build. A failed or cancelled build changes nothing.
 */
export interface VectorTileBuildJob {
  /**
   * The id of the row in karta.jobs that records this run.
   */
  job_id: string;
  /**
   * The layer to publish.
   */
  layer_id: string;
  /**
   * The build's maximum zoom: at most the layer's maximum zoom and at most 16. The minimum zoom is the layer's.
   */
  max_zoom: number;
}
