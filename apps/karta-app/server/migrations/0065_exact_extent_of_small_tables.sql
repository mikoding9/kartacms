-- Hand-written: karta.describe_source of 0004 again, with the exact extent of a small
-- table (D-237). The rest of it is unchanged.

CREATE OR REPLACE FUNCTION karta.describe_source(p_schema text, p_table text, p_geometry_column text)
RETURNS TABLE (geometry_type text, srid integer, attributes jsonb, extent double precision[])
LANGUAGE plpgsql
SECURITY INVOKER
AS $fn$
DECLARE
  v_rel oid;
  v_relkind "char";
  v_box text;
BEGIN
  -- A relation the caller can read; "not granted" and "not there" look the same.
  SELECT c.oid, c.relkind INTO v_rel, v_relkind
  FROM pg_class c
  JOIN pg_namespace ns ON ns.oid = c.relnamespace
  WHERE ns.nspname = p_schema AND c.relname = p_table
    AND c.relkind IN ('r', 'p', 'v', 'm', 'f')
    AND ns.nspname <> 'karta'
    AND has_schema_privilege(ns.oid, 'USAGE')
    AND has_table_privilege(c.oid, 'SELECT');
  IF v_rel IS NULL THEN
    RAISE EXCEPTION USING ERRCODE = 'KA001', DETAIL = 'table_not_found',
      MESSAGE = format('No table %s.%s that Karta can read.', p_schema, p_table);
  END IF;

  SELECT postgis_typmod_type(a.atttypmod), postgis_typmod_srid(a.atttypmod)
  INTO geometry_type, srid
  FROM pg_attribute a
  JOIN pg_type t ON t.oid = a.atttypid
  JOIN pg_extension e ON e.extname = 'postgis' AND t.typnamespace = e.extnamespace
  WHERE a.attrelid = v_rel AND a.attnum > 0 AND NOT a.attisdropped
    AND t.typname = 'geometry' AND a.attname = p_geometry_column;
  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = 'KA001', DETAIL = 'geometry_column_not_found',
      MESSAGE = format('%s.%s has no geometry column %s.', p_schema, p_table, p_geometry_column);
  END IF;

  -- Feature properties: every column but spatial and binary ones (D-044: the
  -- tile path uses this list and never introspects the table).
  SELECT coalesce(jsonb_agg(jsonb_build_object('name', a.attname, 'type', format_type(a.atttypid, a.atttypmod))
           ORDER BY a.attnum), '[]'::jsonb)
  INTO attributes
  FROM pg_attribute a
  JOIN pg_type t ON t.oid = a.atttypid
  WHERE a.attrelid = v_rel AND a.attnum > 0 AND NOT a.attisdropped
    AND t.typname NOT IN ('geometry', 'geography', 'raster', 'bytea');

  -- Extent in WGS84. Of a table up to 64 MB, read from its rows: the planner's
  -- statistics are quick but keep the place of a row that was deleted, until a
  -- VACUUM. Of a larger one, from the statistics when they exist, else from its
  -- rows. Reading is bounded by statement_timeout (left empty on timeout).
  IF v_relkind = 'p' OR v_relkind = 'f'
     OR (v_relkind IN ('r', 'm') AND pg_table_size(v_rel) > 64 * 1024 * 1024) THEN
    BEGIN
      v_box := ST_EstimatedExtent(p_schema, p_table, p_geometry_column)::text;
    EXCEPTION WHEN OTHERS THEN
      v_box := NULL; -- No statistics yet, or a relation kind it does not support.
    END;
  END IF;
  BEGIN
    IF v_box IS NULL THEN
      EXECUTE format('SELECT ST_Extent(%I)::box2d::text FROM %I.%I', p_geometry_column, p_schema, p_table) INTO v_box;
    END IF;
    IF v_box IS NOT NULL THEN
      -- Densify the box before reprojecting it, so curved edges are covered.
      WITH b AS (
        SELECT ST_SetSRID(v_box::box2d::geometry, srid) AS g
      ), tr AS (
        SELECT ST_Transform(ST_Segmentize(g, greatest(ST_XMax(g) - ST_XMin(g), ST_YMax(g) - ST_YMin(g), 1e-9) / 32), 4326) AS g
        FROM b
      )
      SELECT ARRAY[greatest(ST_XMin(g), -180), greatest(ST_YMin(g), -90), least(ST_XMax(g), 180), least(ST_YMax(g), 90)]
      INTO extent FROM tr;
    END IF;
  EXCEPTION WHEN query_canceled THEN
    extent := NULL;
    RAISE NOTICE 'Extent of %.% took too long; left empty.', p_schema, p_table;
  END;

  RETURN NEXT;
END
$fn$;
