-- Hand-written: a renamed field (D-178) keeps its name in the numbers, charts and
-- filters on the pages of maps (D-211), as in the maps' popups (0055) and styles (0057).

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'karta_worker') THEN
    GRANT SELECT (design), UPDATE (design) ON karta.maps TO karta_worker;
  END IF;
END
$$;
