-- Hand-written: the worker's grants on permissions (D-083, D-086, D-117).
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'karta_worker') THEN
    -- A build fails if the layer has a row rule when it completes (D-086).
    -- A re-ingest deletes permissions whose row rule no longer fits the
    -- replaced layer, only when the admin allowed it (D-117).
    GRANT SELECT, DELETE ON karta.permissions TO karta_worker;
  END IF;
END
$$;
