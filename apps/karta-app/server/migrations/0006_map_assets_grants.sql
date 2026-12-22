-- Hand-written: the seeded "Default" sprite set (D-063), and the worker's
-- grants on the map asset tables (D-049, D-050).

INSERT INTO karta.sprite_sets (name, slug) VALUES ('Default', 'default')
ON CONFLICT DO NOTHING;
--> statement-breakpoint

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'karta_worker') THEN
    -- sprite_build reads the icons and records each build on its set;
    -- glyph_build records the font's name and its built glyphs.
    GRANT SELECT, UPDATE ON karta.sprite_sets TO karta_worker;
    GRANT SELECT ON karta.icons TO karta_worker;
    GRANT SELECT, UPDATE ON karta.fonts TO karta_worker;
  END IF;
END
$$;
