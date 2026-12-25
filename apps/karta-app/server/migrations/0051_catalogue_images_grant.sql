-- The cleanup task deletes the catalogue's pictures that its setting doesn't name (D-199),
-- so the worker reads the setting. Only if the role exists (D-050).
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'karta_worker') THEN
    GRANT SELECT (key, value) ON karta.instance_settings TO karta_worker;
  END IF;
END $$;
