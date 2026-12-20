ALTER TABLE "karta"."layers" ADD COLUMN "geometry_type" text;--> statement-breakpoint
ALTER TABLE "karta"."layers" ADD COLUMN "attributes" jsonb DEFAULT '[]'::jsonb NOT NULL;