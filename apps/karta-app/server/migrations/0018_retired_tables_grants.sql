-- Hand-written: the worker's grants on retired tables (D-117). The worker
-- records the tables a re-ingest replaced and drops them in cleanup. karta_app
-- gets read/write through the default privileges of 0001.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'karta_worker') THEN
    GRANT SELECT, INSERT, DELETE ON karta.retired_tables TO karta_worker;
  END IF;
END
$$;
