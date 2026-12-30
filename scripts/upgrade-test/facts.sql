-- What the upgrade test compares before and after the migrations (M46): one JSON
-- document. It must run on the oldest fixture and on the newest schema alike, so
-- columns that came later are read through to_jsonb().
SELECT jsonb_build_object(
  'rows', (
    SELECT jsonb_object_agg(format('%I.%I', schemaname, relname), n ORDER BY schemaname, relname)
    FROM (
      SELECT schemaname, relname,
        (xpath('/row/n/text()', query_to_xml(
          format('SELECT count(*) AS n FROM %I.%I', schemaname, relname), false, true, '')))[1]::text::bigint AS n
      FROM pg_stat_user_tables
      WHERE schemaname IN ('karta', 'karta_data', 'city')
    ) t
  ),
  'migrations', (SELECT count(*) FROM karta.schema_migrations),
  'tablesOwnedByWorker', (SELECT count(*) FROM pg_tables WHERE schemaname = 'karta_data' AND tableowner = 'karta_worker')
);
