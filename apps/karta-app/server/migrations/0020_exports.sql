CREATE TYPE "karta"."export_format" AS ENUM('gpkg', 'geojson', 'csv', 'shapefile', 'flatgeobuf', 'kml');--> statement-breakpoint
ALTER TYPE "karta"."permission_action" ADD VALUE 'export';--> statement-breakpoint
CREATE TABLE "karta"."exports" (
	"id" uuid PRIMARY KEY NOT NULL,
	"layer_id" uuid,
	"job_id" uuid,
	"requested_by" uuid,
	"format" "karta"."export_format" NOT NULL,
	"crs" text NOT NULL,
	"filters" jsonb,
	"attributes" text[],
	"layer_revision" bigint NOT NULL,
	"storage_key" text NOT NULL,
	"filename" text NOT NULL,
	"size_bytes" bigint,
	"feature_count" bigint,
	"expires_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "karta"."exports" ADD CONSTRAINT "exports_layer_id_layers_id_fk" FOREIGN KEY ("layer_id") REFERENCES "karta"."layers"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "karta"."exports" ADD CONSTRAINT "exports_job_id_jobs_id_fk" FOREIGN KEY ("job_id") REFERENCES "karta"."jobs"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "karta"."exports" ADD CONSTRAINT "exports_requested_by_users_id_fk" FOREIGN KEY ("requested_by") REFERENCES "karta"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "exports_storage_key_key" ON "karta"."exports" USING btree ("storage_key");--> statement-breakpoint
CREATE INDEX "exports_requested_by_created_idx" ON "karta"."exports" USING btree ("requested_by","created_at");--> statement-breakpoint
CREATE INDEX "exports_expires_idx" ON "karta"."exports" USING btree ("expires_at");