-- Hand-written: a renamed field (D-178) keeps its name in the styles that maps
-- have for themselves (D-205), as in the maps' popups (0055).

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'karta_worker') THEN
    GRANT SELECT (style), UPDATE (style) ON karta.map_layers TO karta_worker;
  END IF;
END
$$;
