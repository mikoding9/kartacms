ALTER TABLE "karta"."layers" ADD COLUMN "fields" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "karta"."layers" ADD COLUMN "popup_title" text;