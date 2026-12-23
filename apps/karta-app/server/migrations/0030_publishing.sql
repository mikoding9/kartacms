-- Generated, with the grants at the end added by hand: publishing (D-169, D-170).
-- Nothing here may use the new enum value: PostgreSQL refuses it until this commits.
ALTER TYPE "karta"."permission_action" ADD VALUE 'manage';--> statement-breakpoint
ALTER TABLE "karta"."teams" ADD COLUMN "can_make_public" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "karta"."uploads" ADD COLUMN "team_id" uuid;--> statement-breakpoint
ALTER TABLE "karta"."uploads" ADD CONSTRAINT "uploads_team_id_teams_id_fk" FOREIGN KEY ("team_id") REFERENCES "karta"."teams"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "uploads_team_id_idx" ON "karta"."uploads" USING btree ("team_id");--> statement-breakpoint
-- The worker gives an upload's team its rights on the layers it creates, in the
-- transaction that creates them (D-169, rule 14). It reads only whether the team exists.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'karta_worker') THEN
    GRANT INSERT ON karta.permissions TO karta_worker;
    GRANT SELECT (id) ON karta.teams TO karta_worker;
  END IF;
END
$$;
