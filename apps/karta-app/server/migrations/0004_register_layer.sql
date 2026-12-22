-- Hand-written: the shared layer registration (D-058, D-117), and the
-- worker's grants on uploads and jobs (D-049, D-050).
--
-- karta.describe_source is the one description of a table's columns,
-- geometry type, SRID and extent (D-117): karta.register_layer takes its
-- columns and extent from it, and the worker's re-ingest calls it for the new
-- table, so a new layer and a replaced one are described the same way.
--
-- karta.register_layer builds the layer row from a table and inserts it with
-- its starting style, in the caller's transaction, and sends the catalog
-- NOTIFY. karta-app calls it when an admin registers a PostGIS table; the
-- worker calls it in the transaction that completes an ingest. Both functions
-- read only the system catalogs and the table's extent, and never alter the
-- table (rule 1). They run with the caller's rights (SECURITY INVOKER), so
-- they see only what the calling role can read.
--
-- Errors they raise use SQLSTATE KA001, with a stable code in DETAIL
-- (table_not_found, srid_unknown, ...) and a message for people. The messages
-- name the product "Karta" (D-114); SQL cannot import APP_NAME from
-- src/brand.ts, so the name is written here as it is there.

CREATE FUNCTION karta.slugify(input text) RETURNS text
LANGUAGE sql IMMUTABLE PARALLEL SAFE
AS $$
  -- Same rules as slugify() in src/registry/layers.ts: strip accents, lower
  -- case ASCII letters and digits, dashes between, at most 60 characters.
  SELECT coalesce(nullif(
    regexp_replace(
      left(
        regexp_replace(
          regexp_replace(
            lower(regexp_replace(normalize(input, NFKD), '[' || chr(768) || '-' || chr(879) || ']', '', 'g')),
            '[^a-z0-9]+', '-', 'g'),
          '^-+|-+$', '', 'g'),
        60),
      '-+$', ''),
    ''), 'layer')
$$;
--> statement-breakpoint

CREATE FUNCTION karta.style_family(geometry_type text) RETURNS text
LANGUAGE sql IMMUTABLE PARALLEL SAFE
AS $$
  -- Same rules as styleFamily() in src/registry/starting-styles.ts.
  SELECT CASE lower(regexp_replace(regexp_replace(geometry_type, '(ZM|Z|M)$', ''), '^Multi', ''))
    WHEN 'point' THEN 'point'
    WHEN 'linestring' THEN 'line'
    WHEN 'curve' THEN 'line'
    WHEN 'compoundcurve' THEN 'line'
    WHEN 'polygon' THEN 'polygon'
    WHEN 'surface' THEN 'polygon'
    WHEN 'curvepolygon' THEN 'polygon'
    ELSE 'geometry'
  END
$$;
--> statement-breakpoint

CREATE FUNCTION karta.describe_source(p_schema text, p_table text, p_geometry_column text)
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

  -- Extent in WGS84: from the planner's statistics when they exist, else by
  -- scanning the column, bounded by statement_timeout (left empty on timeout).
  IF v_relkind <> 'v' THEN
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
--> statement-breakpoint

CREATE FUNCTION karta.register_layer(
  p_source_type karta.layer_source_type,
  p_schema text,
  p_table text,
  -- null: the table's only geometry column.
  p_geometry_column text,
  -- null: the table's primary key. Required for views and the like.
  p_primary_key text,
  -- null: made from the table name, "country_borders" -> "Country borders".
  p_title text,
  -- The starting styles from packages/schemas/styles, by family:
  -- {"point": {...}, "line": {...}, "polygon": {...}, "geometry": {...}}.
  p_starting_styles jsonb,
  p_upload_id uuid DEFAULT NULL
) RETURNS uuid
LANGUAGE plpgsql
SECURITY INVOKER
AS $fn$
DECLARE
  v_rel oid;
  v_relkind "char";
  geom_type_oid oid;
  geom record;
  geom_count int;
  pk text[];
  v_key_column text;
  v_attrs jsonb;
  v_extent double precision[];
  v_title text;
  v_base text;
  v_slug text;
  n int := 1;
  v_layer_id uuid;
  v_style_id uuid;
  v_style jsonb;
  failed_constraint text;
BEGIN
  SELECT t.oid INTO geom_type_oid
  FROM pg_type t
  JOIN pg_extension e ON e.extname = 'postgis' AND t.typnamespace = e.extnamespace
  WHERE t.typname = 'geometry';

  -- A relation the caller can read, with a geometry column; "not granted" and
  -- "not there" give the same answer, so nothing leaks.
  SELECT c.oid, c.relkind INTO v_rel, v_relkind
  FROM pg_class c
  JOIN pg_namespace ns ON ns.oid = c.relnamespace
  WHERE ns.nspname = p_schema AND c.relname = p_table
    AND c.relkind IN ('r', 'p', 'v', 'm', 'f')
    AND ns.nspname <> 'karta'
    AND has_schema_privilege(ns.oid, 'USAGE')
    AND has_table_privilege(c.oid, 'SELECT')
    AND EXISTS (
      SELECT 1 FROM pg_attribute a
      WHERE a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
        AND a.atttypid = geom_type_oid
    );
  IF v_rel IS NULL THEN
    RAISE EXCEPTION USING ERRCODE = 'KA001', DETAIL = 'table_not_found',
      MESSAGE = format('No table %s.%s with a geometry column that Karta can read. '
        'The database owner grants access (USAGE on the schema, SELECT on the table).', p_schema, p_table);
  END IF;

  -- The geometry column.
  SELECT count(*) INTO geom_count
  FROM pg_attribute a
  WHERE a.attrelid = v_rel AND a.attnum > 0 AND NOT a.attisdropped AND a.atttypid = geom_type_oid;
  SELECT a.attname::text AS name,
         postgis_typmod_type(a.atttypmod) AS type,
         postgis_typmod_srid(a.atttypmod) AS srid
  INTO geom
  FROM pg_attribute a
  WHERE a.attrelid = v_rel AND a.attnum > 0 AND NOT a.attisdropped AND a.atttypid = geom_type_oid
    AND (a.attname = p_geometry_column OR (p_geometry_column IS NULL AND geom_count = 1));
  IF geom.name IS NULL THEN
    RAISE EXCEPTION USING ERRCODE = 'KA001',
      DETAIL = CASE WHEN p_geometry_column IS NULL THEN 'geometry_column_required' ELSE 'geometry_column_not_found' END,
      MESSAGE = format('Choose the geometry column: %s.', (
        SELECT string_agg(a.attname, ', ' ORDER BY a.attnum) FROM pg_attribute a
        WHERE a.attrelid = v_rel AND a.attnum > 0 AND NOT a.attisdropped AND a.atttypid = geom_type_oid));
  END IF;
  IF geom.srid = 0 THEN
    RAISE EXCEPTION USING ERRCODE = 'KA001', DETAIL = 'srid_unknown',
      MESSAGE = format('Column %s has no SRID in its type. Karta never alters your tables: '
        'the owner can set one, e.g. ALTER TABLE ... ALTER COLUMN ... TYPE geometry(<type>, <srid>).', geom.name);
  END IF;

  -- The primary key, or a column the admin names for a view.
  SELECT array_agg(pa.attname::text ORDER BY k.ord) INTO pk
  FROM pg_index i
  CROSS JOIN LATERAL unnest(i.indkey) WITH ORDINALITY AS k(attnum, ord)
  JOIN pg_attribute pa ON pa.attrelid = i.indrelid AND pa.attnum = k.attnum
  WHERE i.indrelid = v_rel AND i.indisprimary;
  IF cardinality(pk) = 1 THEN
    v_key_column := pk[1];
    IF p_primary_key IS NOT NULL AND p_primary_key <> v_key_column THEN
      RAISE EXCEPTION USING ERRCODE = 'KA001', DETAIL = 'primary_key_mismatch',
        MESSAGE = format('The primary key is %s.', v_key_column);
    END IF;
  ELSIF cardinality(pk) > 1 THEN
    RAISE EXCEPTION USING ERRCODE = 'KA001', DETAIL = 'composite_primary_key',
      MESSAGE = format('The primary key of %s.%s has several columns; Karta needs one.', p_schema, p_table);
  ELSIF v_relkind IN ('r', 'p') THEN
    RAISE EXCEPTION USING ERRCODE = 'KA001', DETAIL = 'primary_key_missing',
      MESSAGE = format('%s.%s has no primary key. Karta never alters your tables: ask the owner to add one.',
        p_schema, p_table);
  ELSE
    IF p_primary_key IS NULL OR NOT EXISTS (
      SELECT 1 FROM pg_attribute a
      JOIN pg_type t ON t.oid = a.atttypid
      WHERE a.attrelid = v_rel AND a.attnum > 0 AND NOT a.attisdropped AND a.attname = p_primary_key
        AND t.typname NOT IN ('geometry', 'geography', 'raster', 'bytea')
    ) THEN
      RAISE EXCEPTION USING ERRCODE = 'KA001', DETAIL = 'primary_key_required',
        MESSAGE = format('%s.%s is a %s: name a column with unique values as primaryKey.', p_schema, p_table,
          CASE v_relkind WHEN 'v' THEN 'view' WHEN 'm' THEN 'materialized view' ELSE 'foreign table' END);
    END IF;
    v_key_column := p_primary_key;
  END IF;

  -- Columns and extent: the one description of a table (D-117), shared with
  -- the worker's re-ingest.
  SELECT d.attributes, d.extent INTO v_attrs, v_extent
  FROM karta.describe_source(p_schema, p_table, geom.name) d;

  v_title := coalesce(nullif(trim(p_title), ''), (
    SELECT CASE WHEN w = '' THEN p_table ELSE upper(left(w, 1)) || substr(w, 2) END
    FROM (SELECT trim(regexp_replace(p_table, '[_-]+', ' ', 'g')) AS w) x));

  v_style := p_starting_styles -> karta.style_family(geom.type);
  IF v_style IS NULL OR jsonb_typeof(v_style) <> 'object' THEN
    RAISE EXCEPTION 'No starting style for the % family', karta.style_family(geom.type);
  END IF;

  v_base := karta.slugify(coalesce(nullif(trim(p_title), ''), p_table));
  LOOP
    v_slug := CASE WHEN n = 1 THEN v_base ELSE v_base || '-' || n END;
    IF NOT EXISTS (SELECT 1 FROM karta.layers l WHERE l.slug = v_slug) THEN
      BEGIN
        INSERT INTO karta.layers (slug, kind, source_type, source_schema, source_table, geometry_column,
          geometry_type, srid, primary_key, upload_id, attributes, title, extent)
        VALUES (v_slug, 'vector', p_source_type, p_schema, p_table, geom.name,
          geom.type, geom.srid, v_key_column, p_upload_id, v_attrs, v_title, v_extent)
        RETURNING id INTO v_layer_id;
        EXIT;
      EXCEPTION WHEN unique_violation THEN
        GET STACKED DIAGNOSTICS failed_constraint = CONSTRAINT_NAME;
        IF failed_constraint = 'layers_source_table_key' THEN
          RAISE EXCEPTION USING ERRCODE = 'KA001', DETAIL = 'already_registered',
            MESSAGE = format('%s.%s is already registered as a layer.', p_schema, p_table);
        ELSIF failed_constraint <> 'layers_slug_key' THEN
          RAISE;
        END IF;
        -- Someone took the slug between the check and the insert: try the next one.
      END;
    END IF;
    n := n + 1;
  END LOOP;

  INSERT INTO karta.styles (layer_id, name, spec) VALUES (v_layer_id, 'Default', v_style)
  RETURNING id INTO v_style_id;
  UPDATE karta.layers SET default_style_id = v_style_id WHERE id = v_layer_id;

  -- Delivered only if the caller's transaction commits (D-049).
  PERFORM pg_notify('karta_catalog',
    jsonb_build_object('entity', 'layer', 'id', v_layer_id, 'action', 'insert')::text);
  RETURN v_layer_id;
END
$fn$;
--> statement-breakpoint

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'karta_worker') THEN
    -- The job record (rule 8) and the uploads it completes (D-049).
    GRANT SELECT, INSERT, UPDATE ON karta.jobs TO karta_worker;
    GRANT SELECT, UPDATE ON karta.uploads TO karta_worker;
  END IF;
END
$$;
