-- Hand-written: four fixed roles and teams (D-165). What a role was becomes a
-- team, by rename, so its id, permissions, map shares and grants stay. The
-- admin roles go: their users become admins, who need no team.
CREATE TYPE "karta"."user_role" AS ENUM('admin', 'publisher', 'editor', 'viewer');--> statement-breakpoint
ALTER TABLE "karta"."users" ADD COLUMN "role" "karta"."user_role";--> statement-breakpoint
-- An editor's role had write on a layer it could read; without read, write meant nothing (D-125).
UPDATE "karta"."users" u SET "role" = CASE
	WHEN r."is_admin" THEN 'admin'
	WHEN EXISTS (
		SELECT 1 FROM "karta"."permissions" w
		JOIN "karta"."permissions" p ON p."role_id" = w."role_id" AND p."layer_id" = w."layer_id" AND p."action" = 'read'
		WHERE w."role_id" = r."id" AND w."action" = 'write'
	) THEN 'editor'
	ELSE 'viewer'
END::"karta"."user_role"
FROM "karta"."roles" r WHERE r."id" = u."role_id";--> statement-breakpoint
ALTER TABLE "karta"."users" ALTER COLUMN "role" SET NOT NULL;--> statement-breakpoint
CREATE TABLE "karta"."team_members" (
	"team_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"added_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "team_members_team_id_user_id_pk" PRIMARY KEY("team_id","user_id")
);
--> statement-breakpoint
INSERT INTO "karta"."team_members" ("team_id", "user_id")
SELECT u."role_id", u."id" FROM "karta"."users" u
JOIN "karta"."roles" r ON r."id" = u."role_id"
WHERE NOT r."is_admin";--> statement-breakpoint
-- Takes the column's index and foreign key with it.
ALTER TABLE "karta"."users" DROP COLUMN "role_id";--> statement-breakpoint
-- Permissions and shares of an admin role never meant anything; they cascade.
DELETE FROM "karta"."roles" WHERE "is_admin";--> statement-breakpoint
ALTER TABLE "karta"."roles" RENAME TO "teams";--> statement-breakpoint
ALTER TABLE "karta"."teams" DROP COLUMN "is_admin";--> statement-breakpoint
ALTER TABLE "karta"."teams" ADD COLUMN "description" text;--> statement-breakpoint
ALTER TABLE "karta"."teams" RENAME CONSTRAINT "roles_pkey" TO "teams_pkey";--> statement-breakpoint
ALTER INDEX "karta"."roles_name_key" RENAME TO "teams_name_key";--> statement-breakpoint
ALTER TABLE "karta"."permissions" RENAME COLUMN "role_id" TO "team_id";--> statement-breakpoint
ALTER TABLE "karta"."permissions" RENAME CONSTRAINT "permissions_role_id_roles_id_fk" TO "permissions_team_id_teams_id_fk";--> statement-breakpoint
ALTER INDEX "karta"."permissions_role_layer_action_key" RENAME TO "permissions_team_layer_action_key";--> statement-breakpoint
ALTER TABLE "karta"."map_roles" RENAME TO "map_teams";--> statement-breakpoint
ALTER TABLE "karta"."map_teams" RENAME COLUMN "role_id" TO "team_id";--> statement-breakpoint
ALTER TABLE "karta"."map_teams" RENAME CONSTRAINT "map_roles_map_id_role_id_pk" TO "map_teams_map_id_team_id_pk";--> statement-breakpoint
ALTER TABLE "karta"."map_teams" RENAME CONSTRAINT "map_roles_map_id_maps_id_fk" TO "map_teams_map_id_maps_id_fk";--> statement-breakpoint
ALTER TABLE "karta"."map_teams" RENAME CONSTRAINT "map_roles_role_id_roles_id_fk" TO "map_teams_team_id_teams_id_fk";--> statement-breakpoint
ALTER TABLE "karta"."map_teams" RENAME CONSTRAINT "map_roles_created_by_users_id_fk" TO "map_teams_created_by_users_id_fk";--> statement-breakpoint
ALTER INDEX "karta"."map_roles_role_id_idx" RENAME TO "map_teams_team_id_idx";--> statement-breakpoint
-- PostgreSQL 18 names NOT NULL constraints after the table and column; older versions have none.
DO $$
DECLARE c record;
BEGIN
  FOR c IN
    SELECT con.conrelid::regclass AS tbl, con.conname AS old,
      replace(replace(con.conname, 'roles_', 'teams_'), 'role_id', 'team_id') AS new
    FROM pg_constraint con
    WHERE con.contype = 'n'
      AND con.conrelid IN ('karta.teams'::regclass, 'karta.permissions'::regclass, 'karta.map_teams'::regclass)
      AND (con.conname LIKE '%roles\_%' OR con.conname LIKE '%role\_id%')
  LOOP
    EXECUTE format('ALTER TABLE %s RENAME CONSTRAINT %I TO %I', c.tbl, c.old, c.new);
  END LOOP;
END $$;
--> statement-breakpoint
ALTER TABLE "karta"."team_members" ADD CONSTRAINT "team_members_team_id_teams_id_fk" FOREIGN KEY ("team_id") REFERENCES "karta"."teams"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "karta"."team_members" ADD CONSTRAINT "team_members_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "karta"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "karta"."team_members" ADD CONSTRAINT "team_members_added_by_users_id_fk" FOREIGN KEY ("added_by") REFERENCES "karta"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "team_members_user_id_idx" ON "karta"."team_members" USING btree ("user_id");
