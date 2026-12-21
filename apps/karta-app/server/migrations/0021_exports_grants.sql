-- Hand-written: the worker's grants on exports (D-049, D-050, D-100).
-- karta_app gets read/write through the default privileges of 0001.

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'karta_worker') THEN
    -- The export task records the file's size and feature count; cleanup
    -- deletes expired rows after their files. karta-app inserts them.
    GRANT SELECT, UPDATE, DELETE ON karta.exports TO karta_worker;
  END IF;
END
$$;
