-- Hand-written: grants to the runtime roles (D-047, D-049, D-050).
-- Each block runs only if the role exists, so an install that uses a single
-- PostgreSQL URL (and therefore none of these roles) migrates unchanged.

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'karta_app') THEN
    GRANT USAGE ON SCHEMA karta TO karta_app;
    -- Read/write on kartaCMS's own tables, no DDL.
    GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA karta TO karta_app;
    GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA karta TO karta_app;
    -- Tables added by later migrations get the same rights automatically.
    ALTER DEFAULT PRIVILEGES IN SCHEMA karta
      GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO karta_app;
    ALTER DEFAULT PRIVILEGES IN SCHEMA karta
      GRANT USAGE, SELECT ON SEQUENCES TO karta_app;
    -- The migration journal belongs to the migration role alone.
    REVOKE ALL ON karta.schema_migrations FROM karta_app;
  END IF;

  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'karta_worker') THEN
    GRANT USAGE ON SCHEMA karta TO karta_worker;
    -- The worker writes the catalog rows for what it produces (D-049).
    -- Later migrations grant it jobs, builds, exports, uploads and tile_cache
    -- explicitly, table by table.
    GRANT SELECT, INSERT, UPDATE ON karta.layers, karta.styles TO karta_worker;
  END IF;
END
$$;
