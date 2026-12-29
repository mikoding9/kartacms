-- Hand-written: cached tiles are kept gzipped (D-249). The tiles there now are plain;
-- each is drawn again when it is next asked for.
TRUNCATE karta.tile_cache;
--> statement-breakpoint

-- With a new name, a replica of the version before, still running during an upgrade,
-- can't keep a plain tile here: it draws its tiles live until it stops.
ALTER TABLE karta.tile_cache RENAME COLUMN tile TO gzipped;
--> statement-breakpoint

-- PostgreSQL need not try to compress them again.
ALTER TABLE karta.tile_cache ALTER COLUMN gzipped SET STORAGE EXTERNAL;
