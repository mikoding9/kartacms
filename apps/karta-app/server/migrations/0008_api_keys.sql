CREATE TYPE "karta"."api_key_kind" AS ENUM('map', 'personal');--> statement-breakpoint
CREATE TABLE "karta"."api_keys" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" text NOT NULL,
	"kind" "karta"."api_key_kind" NOT NULL,
	"map_id" uuid,
	"user_id" uuid,
	"prefix" text NOT NULL,
	"key_hash" text NOT NULL,
	"expires_at" timestamp with time zone,
	"revoked_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "api_keys_kind_map" CHECK (("karta"."api_keys"."kind" = 'map') = ("karta"."api_keys"."map_id" is not null))
);
--> statement-breakpoint
ALTER TABLE "karta"."api_keys" ADD CONSTRAINT "api_keys_map_id_maps_id_fk" FOREIGN KEY ("map_id") REFERENCES "karta"."maps"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "karta"."api_keys" ADD CONSTRAINT "api_keys_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "karta"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "api_keys_key_hash_key" ON "karta"."api_keys" USING btree ("key_hash");--> statement-breakpoint
CREATE UNIQUE INDEX "api_keys_prefix_key" ON "karta"."api_keys" USING btree ("prefix");--> statement-breakpoint
CREATE INDEX "api_keys_map_id_idx" ON "karta"."api_keys" USING btree ("map_id");--> statement-breakpoint
CREATE INDEX "api_keys_user_id_idx" ON "karta"."api_keys" USING btree ("user_id");