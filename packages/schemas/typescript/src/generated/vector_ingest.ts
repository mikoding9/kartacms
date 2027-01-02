// Generated from packages/schemas. Do not edit; run `pnpm codegen`.

/**
 * Payload of the vector ingest task: load an uploaded file into new tables in the data schema and register each as a layer (D-048, D-049, D-059), or, with layer_id, replace that upload layer's data with one table of the file (re-ingest, D-116, D-117). Carries ids and the uploader's choices only; the worker reads the upload's key, name and type from the database (D-061).
 */
export interface VectorIngestJob {
  /**
   * The id of the row in karta.jobs that records this run.
   */
  job_id: string;
  /**
   * The id of the row in karta.uploads to load.
   */
  upload_id: string;
  /**
   * Re-ingest: the upload layer whose data this upload replaces (D-116). Absent for a new upload.
   */
  layer_id?: string;
  /**
   * A new upload: the team that gets read, export and manage on each layer the job creates, and write (D-169). If the team is gone by then, the layers are for admins only and the result has team_gone. Absent: admins only. Never with layer_id.
   */
  team_id?: string;
  /**
   * Re-ingest: the table of the file to load, by its name in the file, when the file holds several (D-117). Absent: the file's only table.
   */
  source_table?: string;
  /**
   * The coordinate system the uploader chose for the file's coordinates, as a PostGIS SRID (D-119, D-281). It says how to read them and converts nothing, and it goes before the system the file names. Absent: the file's own; for a CSV, WGS84 (EPSG:4326). Never for KML, which is always WGS84.
   */
  source_srid?: number;
  /**
   * Re-ingest: go ahead when row rules, the feature-id column or the time attribute use columns the new data lacks; those permissions are deleted and the settings reset (D-117). Absent or false: such a replace is refused.
   */
  allow_dropped_columns?: boolean;
  /**
   * Re-ingest: the person who asked isn't an admin, so a replace that would remove a row rule is refused, whatever allow_dropped_columns says (D-169).
   */
  keep_row_rules?: boolean;
  /**
   * Re-ingest: fail when the new data has no rows and the layer's data has some (D-176). A schedule sets it, since nobody looks at the file before it goes in.
   */
  refuse_empty?: boolean;
  /**
   * Replace only: the person agreed that the layer's attachments go with its data (D-186). Without it, a layer that has attachments is not replaced.
   */
  drop_attachments?: boolean;
}
