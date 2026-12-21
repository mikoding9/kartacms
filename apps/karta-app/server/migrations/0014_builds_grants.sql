-- Hand-written: the worker's grants on builds (D-049, D-050, D-078, D-081).
-- karta_app gets read/write through the default privileges of 0001.

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'karta_worker') THEN
    -- vector_tile_build inserts the finished build and supersedes the previous
    -- one; cleanup deletes superseded rows after their files. The layer's
    -- pointer and mode are set through the UPDATE on layers granted in 0001.
    GRANT SELECT, INSERT, UPDATE, DELETE ON karta.builds TO karta_worker;
  END IF;
END
$$;
