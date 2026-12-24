// Generated from packages/schemas. Do not edit; run `pnpm codegen`.

/**
 * Payload of the task that makes an empty layer (D-179). The worker creates the table in the data schema, in WGS84, with its key, its geometry column and its index, and in the same transaction the layer with its starting style and the team's permissions, as for an upload, and completes the job.
 */
export interface LayerCreateJob {
  /**
   * The id of the row in karta.jobs that records this run.
   */
  job_id: string;
  /**
   * The layer's title; the table's name is made from it.
   */
  title: string;
  /**
   * The team that gets read, export, write and manage on the layer (D-169). Without it the layer is for admins only.
   */
  team_id?: string;
  /**
   * The kind of geometry. The column takes its multi form.
   */
  geometry_type: "point" | "line" | "polygon";
  /**
   * The layer's fields, in order. The key and the geometry are made besides.
   *
   * @maxItems 200
   */
  fields: LayerCreateField[];
}
export interface LayerCreateField {
  /**
   * The field's name, as typed.
   */
  name: string;
  /**
   * They become text, bigint, double precision, boolean, date and timestamptz.
   */
  type: "text" | "integer" | "decimal" | "boolean" | "date" | "datetime";
}
