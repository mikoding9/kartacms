-- Hand-written: what the worker may change for a layer's fields (D-178).
-- It already writes layers, styles and exports. karta_app gets read/write
-- through the default privileges of 0001.

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'karta_worker') THEN
    -- A renamed field keeps its name in the maps' filters (D-175). The map's
    -- revision goes with it, so an editor that holds the old filter is told.
    GRANT SELECT (map_id, layer_id, filter), UPDATE (filter) ON karta.map_layers TO karta_worker;
    GRANT SELECT (id, revision), UPDATE (revision) ON karta.maps TO karta_worker;
    -- And in row rules: the column of the rule only, never who or what it is for.
    GRANT UPDATE (row_filter) ON karta.permissions TO karta_worker;
    -- And in the edit history, so earlier values stay with the field.
    GRANT SELECT, UPDATE (before, after) ON karta.feature_edits TO karta_worker;
  END IF;
END
$$;
