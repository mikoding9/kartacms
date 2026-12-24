// Generated from packages/schemas. Do not edit; run `pnpm codegen`.

/**
 * Payload of the task that adds, renames or removes one field of an uploaded layer (D-178). In one transaction the worker changes the column of the layer's table in the data schema, the layer's attributes and everything in the catalogue that names the field, and completes the job; a published layer is rebuilt afterwards. A failed or cancelled job changes nothing. The key and the geometry are not fields.
 */
export interface LayerFieldsJob {
  /**
   * The id of the row in karta.jobs that records this run.
   */
  job_id: string;
  /**
   * The layer whose field changes.
   */
  layer_id: string;
  /**
   * What to do with the field.
   */
  action: "add" | "rename" | "remove";
  /**
   * The field, by its exact name. For add, the new field's name.
   */
  name: string;
  /**
   * The name a rename gives the field; only for rename.
   */
  new_name?: string;
  /**
   * The type of an added field; only for add. They become text, bigint, double precision, boolean, date and timestamptz.
   */
  type?: "text" | "integer" | "decimal" | "boolean" | "date" | "datetime";
}
