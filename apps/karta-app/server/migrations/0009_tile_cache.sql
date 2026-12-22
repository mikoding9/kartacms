-- Hand-written: the tile cache for cached mode (D-014, D-074, D-075).
-- Unlogged, because every tile can be rendered again: PostgreSQL empties it
-- after a crash, which is fine for a cache. drizzle-kit cannot declare an
-- unlogged table, so it is not in src/db/schema.ts; the tile engine and the
-- purge reach it through raw SQL.
--
-- No foreign key to karta.layers: deleting a layer never waits on a cascade
-- through its tiles. The purge removes tiles of layers that no longer exist.

CREATE UNLOGGED TABLE IF NOT EXISTS karta.tile_cache (
  layer_id uuid NOT NULL,
  revision bigint NOT NULL,
  z smallint NOT NULL,
  x integer NOT NULL,
  y integer NOT NULL,
  -- The MVT bytes as rendered; an empty tile is stored as zero bytes.
  tile bytea NOT NULL,
  -- Hash of the bytes, the same as a live tile's ETag (D-051).
  etag text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT tile_cache_pkey PRIMARY KEY (layer_id, revision, z, x, y)
);
--> statement-breakpoint

-- Serves the purge of expired tiles and the "oldest tile" statistic.
CREATE INDEX IF NOT EXISTS tile_cache_layer_created_idx
  ON karta.tile_cache (layer_id, created_at);
--> statement-breakpoint

DO $$
BEGIN
  -- karta_app reads and writes it through the default privileges of 0001.
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'karta_worker') THEN
    -- The purge only reads and deletes (D-076).
    GRANT SELECT, DELETE ON karta.tile_cache TO karta_worker;
  END IF;
END
$$;
