-- Hand-written: a renamed field (D-178) keeps its name in the texts of a map's
-- popups and labels too (D-206), as in the maps' filters (0037).

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'karta_worker') THEN
    GRANT SELECT (interaction), UPDATE (interaction) ON karta.map_layers TO karta_worker;
  END IF;
END
$$;
