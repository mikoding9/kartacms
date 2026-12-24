-- The worker looks at attachments, removes them with a layer's old data, and deletes
-- what nobody uses (D-186, D-187). It never adds one. Only where the role exists (D-050).
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'karta_worker') THEN
    GRANT SELECT, UPDATE, DELETE ON karta.attachments TO karta_worker;
  END IF;
END
$$;
