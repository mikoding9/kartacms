-- What restoring a feature needs of the edit log, and its retention (D-181).
ALTER TABLE "karta"."feature_edits" ADD COLUMN "before_geometry" "bytea";--> statement-breakpoint
ALTER TABLE "karta"."feature_edits" ADD COLUMN "after_geometry" "bytea";--> statement-breakpoint
ALTER TABLE "karta"."feature_edits" ADD COLUMN "source_table" text;--> statement-breakpoint
CREATE INDEX "feature_edits_created_idx" ON "karta"."feature_edits" USING btree ("created_at");--> statement-breakpoint
-- Hand-written: the worker's cleanup deletes edits past KARTA_EDIT_HISTORY_DAYS.
-- Only if the role exists (D-050).
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'karta_worker') THEN
    GRANT SELECT (created_at), DELETE ON karta.feature_edits TO karta_worker;
  END IF;
END $$;
