-- Hand-written: the worker's read on permissions, and the seeded role's new
-- name (D-083, D-086).

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'karta_worker') THEN
    -- A build fails if the layer has a row rule when it completes (D-086).
    GRANT SELECT ON karta.permissions TO karta_worker;
  END IF;
END
$$;
--> statement-breakpoint

-- Only admins change anything shared in version 1, so the seeded "Editor" is
-- a "Viewer". Renamed only if it still has the seeded name and no "Viewer"
-- exists; a role an admin renamed or created is left alone.
UPDATE karta.roles SET name = 'Viewer'
WHERE name = 'Editor' AND is_admin = false
  AND NOT EXISTS (SELECT 1 FROM karta.roles WHERE name = 'Viewer');
