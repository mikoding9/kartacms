CREATE TYPE "karta"."attachment_kind" AS ENUM('image', 'pdf');--> statement-breakpoint
CREATE TYPE "karta"."attachment_status" AS ENUM('pending', 'processing', 'ready', 'failed');--> statement-breakpoint
CREATE TABLE "karta"."attachments" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"layer_id" uuid,
	"source_table" text NOT NULL,
	"id_column" text NOT NULL,
	"feature_id" text NOT NULL,
	"status" "karta"."attachment_status" DEFAULT 'pending' NOT NULL,
	"kind" "karta"."attachment_kind",
	"filename" text NOT NULL,
	"content_type" text NOT NULL,
	"caption" text,
	"position" integer NOT NULL,
	"original_key" text NOT NULL,
	"large_key" text,
	"small_key" text,
	"size" bigint NOT NULL,
	"versions_size" bigint DEFAULT 0 NOT NULL,
	"width" integer,
	"height" integer,
	"error" text,
	"created_by" uuid,
	"deleted_at" timestamp with time zone,
	"deleted_by" uuid,
	"deleted_with_feature" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "attachments_ready_is_whole" CHECK ("karta"."attachments"."status" <> 'ready' or ("karta"."attachments"."kind" is not null and
        ("karta"."attachments"."kind" = 'image') = ("karta"."attachments"."large_key" is not null and "karta"."attachments"."small_key" is not null)))
);
--> statement-breakpoint
ALTER TABLE "karta"."builds" ADD COLUMN "source_table" text;--> statement-breakpoint
ALTER TABLE "karta"."layers" ADD COLUMN "attachments_enabled" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "karta"."layers" ADD COLUMN "attachments_private" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "karta"."attachments" ADD CONSTRAINT "attachments_layer_id_layers_id_fk" FOREIGN KEY ("layer_id") REFERENCES "karta"."layers"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "karta"."attachments" ADD CONSTRAINT "attachments_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "karta"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "karta"."attachments" ADD CONSTRAINT "attachments_deleted_by_users_id_fk" FOREIGN KEY ("deleted_by") REFERENCES "karta"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "attachments_layer_feature_idx" ON "karta"."attachments" USING btree ("layer_id","feature_id");--> statement-breakpoint
CREATE INDEX "attachments_deleted_idx" ON "karta"."attachments" USING btree ("deleted_at") WHERE "karta"."attachments"."deleted_at" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "attachments_original_key_key" ON "karta"."attachments" USING btree ("original_key");