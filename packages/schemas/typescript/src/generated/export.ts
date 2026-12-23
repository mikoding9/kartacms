// Generated from packages/schemas. Do not edit; run `pnpm codegen`.

/**
 * Payload of the task that writes one layer to a download file (D-097). The worker reads the layer's source table as its own role, applies the rules below (compiled by karta_worker/rules.py, D-098), reprojects in PostGIS, writes the file with ogr2ogr, uploads it under the export's storage key, and in the transaction that completes the job records its size and feature count on the export row. The export row (karta.exports) holds the format, system and key; the payload names it and carries the rules, which are never SQL.
 */
export interface ExportJob {
  /**
   * The id of the row in karta.jobs that records this run.
   */
  job_id: string;
  /**
   * The row in karta.exports to fill in.
   */
  export_id: string;
  /**
   * Row rules every exported row must match, all of them: the requester's export rule, resolved when the export was created (D-099), which for a member of several teams may be an any of their teams' rules (D-166), and the export's own area and filters (D-098). Empty for the whole layer.
   *
   * Items: One row rule, as rules/row_rule.schema.json defines it, or an any of up to 20 of them, each within the limits of one rule. karta-app validates it before queuing; the worker's compiler refuses anything else.
   */
  rules: {
    [k: string]: unknown;
  }[];
}
