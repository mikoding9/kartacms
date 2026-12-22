CREATE TYPE "karta"."invitation_kind" AS ENUM('invite', 'reset');--> statement-breakpoint
CREATE TYPE "karta"."permission_action" AS ENUM('read', 'export', 'write');--> statement-breakpoint
CREATE TABLE "karta"."invitations" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"kind" "karta"."invitation_kind" NOT NULL,
	"token_hash" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"used_at" timestamp with time zone,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "karta"."permissions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"role_id" uuid NOT NULL,
	"layer_id" uuid NOT NULL,
	"action" "karta"."permission_action" NOT NULL,
	"row_filter" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "karta"."invitations" ADD CONSTRAINT "invitations_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "karta"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "karta"."invitations" ADD CONSTRAINT "invitations_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "karta"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "karta"."permissions" ADD CONSTRAINT "permissions_role_id_roles_id_fk" FOREIGN KEY ("role_id") REFERENCES "karta"."roles"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "karta"."permissions" ADD CONSTRAINT "permissions_layer_id_layers_id_fk" FOREIGN KEY ("layer_id") REFERENCES "karta"."layers"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "invitations_token_hash_key" ON "karta"."invitations" USING btree ("token_hash");--> statement-breakpoint
CREATE INDEX "invitations_user_idx" ON "karta"."invitations" USING btree ("user_id");--> statement-breakpoint
CREATE UNIQUE INDEX "permissions_role_layer_action_key" ON "karta"."permissions" USING btree ("role_id","layer_id","action");--> statement-breakpoint
CREATE INDEX "permissions_layer_idx" ON "karta"."permissions" USING btree ("layer_id");