// Generated from packages/schemas. Do not edit; run `pnpm codegen`.

/**
 * Payload of the task that processes an uploaded raster (D-102 to D-106). The worker opens the upload with the raster driver allowlist, inspects it, takes the given settings or proposes them, writes a Web Mercator COG and a raster PMTiles file of display tiles under new keys, and in the transaction that completes the job inserts the build and, for a new layer, the layer (published) with its starting style; for a reprocess it swaps the layer's build and supersedes the old one.
 */
export interface RasterBuildJob {
  /**
   * The id of the row in karta.jobs that records this run.
   */
  job_id: string;
  /**
   * The id of the row in karta.uploads holding the raster.
   */
  upload_id: string;
  /**
   * The raster layer to rebuild: from its own upload (reprocess), or from a new upload that replaces its file (re-ingest, D-116). Absent for a new upload.
   */
  layer_id?: string;
  /**
   * A new upload: the team that gets read, export and manage on each layer the job creates (D-169). If the team is gone by then, the layers are for admins only and the result has team_gone. Absent: admins only. Never with layer_id.
   */
  team_id?: string;
  settings?: RasterSettings;
}
/**
 * How the raster is treated (D-103). Absent: the worker proposes settings from the inspection and records them on the layer.
 */
export interface RasterSettings {
  /**
   * imagery: RGB(A) Byte, or a palette expanded to RGBA; data: one numeric band encoded for colour relief; multiband: three chosen bands stretched to RGB.
   */
  kind: "imagery" | "data" | "multiband";
  /**
   * data only: the band is elevation, so the starting style adds a hillshade.
   */
  elevation?: boolean;
  /**
   * data only: the band holds class codes, not measurements, so it is never blended: the warp and the overviews use nearest. Proposed for a single 8-bit band without a colour table. Not with elevation.
   */
  categorical?: boolean;
  /**
   * data only: the band to encode, 1-based. Default 1.
   */
  band?: number;
  /**
   * multiband only: the bands for red, green and blue, 1-based.
   *
   * @minItems 3
   * @maxItems 3
   */
  bands?: [number, number, number];
  /**
   * multiband only: minmax uses each band's minimum and maximum; percent uses the 2nd and 98th percentiles.
   */
  stretch?: "minmax" | "percent";
  /**
   * Overrides the file's nodata value; null keeps the file's.
   */
  nodata?: number | null;
}
