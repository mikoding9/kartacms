CREATE TABLE "karta"."instance_settings" (
	"key" text PRIMARY KEY NOT NULL,
	"value" jsonb NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "karta"."layers" ADD COLUMN "keywords" text[] DEFAULT '{}'::text[] NOT NULL;--> statement-breakpoint
ALTER TABLE "karta"."layers" ADD COLUMN "contact" text;--> statement-breakpoint
ALTER TABLE "karta"."layers" ADD COLUMN "thumbnail_id" uuid;--> statement-breakpoint
ALTER TABLE "karta"."layers" ADD COLUMN "thumbnail_type" text;--> statement-breakpoint
ALTER TABLE "karta"."maps" ADD COLUMN "keywords" text[] DEFAULT '{}'::text[] NOT NULL;--> statement-breakpoint
ALTER TABLE "karta"."maps" ADD COLUMN "thumbnail_id" uuid;--> statement-breakpoint
ALTER TABLE "karta"."maps" ADD COLUMN "thumbnail_type" text;