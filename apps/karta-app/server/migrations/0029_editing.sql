CREATE TYPE "karta"."feature_edit_action" AS ENUM('insert', 'update', 'delete');--> statement-breakpoint
ALTER TYPE "karta"."permission_action" ADD VALUE 'write';--> statement-breakpoint
CREATE TABLE "karta"."feature_edits" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"layer_id" uuid NOT NULL,
	"feature_id" text NOT NULL,
	"action" "karta"."feature_edit_action" NOT NULL,
	"user_id" uuid,
	"before" jsonb,
	"after" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "karta"."feature_edits" ADD CONSTRAINT "feature_edits_layer_id_layers_id_fk" FOREIGN KEY ("layer_id") REFERENCES "karta"."layers"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "karta"."feature_edits" ADD CONSTRAINT "feature_edits_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "karta"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "feature_edits_layer_created_idx" ON "karta"."feature_edits" USING btree ("layer_id","created_at");--> statement-breakpoint
CREATE INDEX "feature_edits_layer_feature_idx" ON "karta"."feature_edits" USING btree ("layer_id","feature_id");