CREATE TYPE "karta"."font_status" AS ENUM('pending', 'ready', 'failed');--> statement-breakpoint
CREATE TABLE "karta"."fonts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" text,
	"status" "karta"."font_status" DEFAULT 'pending' NOT NULL,
	"error" text,
	"filename" text NOT NULL,
	"source_key" text NOT NULL,
	"storage_prefix" text,
	"uploaded_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "karta"."icons" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"sprite_set_id" uuid NOT NULL,
	"name" text NOT NULL,
	"storage_key" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "karta"."sprite_sets" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" text NOT NULL,
	"slug" text NOT NULL,
	"storage_prefix" text,
	"revision" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "karta"."fonts" ADD CONSTRAINT "fonts_uploaded_by_users_id_fk" FOREIGN KEY ("uploaded_by") REFERENCES "karta"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "karta"."icons" ADD CONSTRAINT "icons_sprite_set_id_sprite_sets_id_fk" FOREIGN KEY ("sprite_set_id") REFERENCES "karta"."sprite_sets"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "fonts_name_key" ON "karta"."fonts" USING btree ("name") WHERE "karta"."fonts"."name" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "icons_set_name_key" ON "karta"."icons" USING btree ("sprite_set_id","name");--> statement-breakpoint
CREATE UNIQUE INDEX "sprite_sets_slug_key" ON "karta"."sprite_sets" USING btree ("slug");--> statement-breakpoint
CREATE UNIQUE INDEX "sprite_sets_name_key" ON "karta"."sprite_sets" USING btree ("name");