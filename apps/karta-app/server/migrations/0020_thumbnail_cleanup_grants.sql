-- The cleanup task deletes thumbnails no layer or map points at (D-123), so the
-- worker reads which thumbnail each map has. Only if the role exists (D-050).
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'karta_worker') THEN
    GRANT SELECT (id, thumbnail_id) ON karta.maps TO karta_worker;
  END IF;
END $$;
