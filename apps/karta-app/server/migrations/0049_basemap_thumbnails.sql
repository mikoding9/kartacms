ALTER TABLE "karta"."basemaps" ADD COLUMN "thumbnail_id" uuid;--> statement-breakpoint
ALTER TABLE "karta"."basemaps" ADD COLUMN "thumbnail_type" text;--> statement-breakpoint
-- By hand: the cleanup task keeps the thumbnails that basemaps point at (D-198), so the
-- worker reads which one each has. Only if the role exists (D-050).
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'karta_worker') THEN
    GRANT SELECT (id, thumbnail_id) ON karta.basemaps TO karta_worker;
  END IF;
END $$;
