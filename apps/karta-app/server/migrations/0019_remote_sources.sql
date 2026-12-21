CREATE TYPE "karta"."remote_protocol" AS ENUM('xyz', 'wms', 'vector_xyz', 'tilejson', 'pmtiles');--> statement-breakpoint
CREATE TABLE "karta"."remote_sources" (
	"layer_id" uuid PRIMARY KEY NOT NULL,
	"protocol" "karta"."remote_protocol" NOT NULL,
	"url" text NOT NULL,
	"url_template" text NOT NULL,
	"options" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"proxy" boolean DEFAULT false NOT NULL,
	"header_rules" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"query_rules" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"secret_ciphertext" "bytea",
	"secret_updated_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "remote_sources_secret_needs_proxy" CHECK ("karta"."remote_sources"."proxy" or "karta"."remote_sources"."secret_ciphertext" is null)
);
--> statement-breakpoint
ALTER TABLE "karta"."remote_sources" ADD CONSTRAINT "remote_sources_layer_id_layers_id_fk" FOREIGN KEY ("layer_id") REFERENCES "karta"."layers"("id") ON DELETE cascade ON UPDATE no action;