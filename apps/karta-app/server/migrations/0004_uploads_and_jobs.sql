CREATE TYPE "karta"."job_status" AS ENUM('queued', 'running', 'succeeded', 'failed', 'cancelled');--> statement-breakpoint
CREATE TYPE "karta"."upload_status" AS ENUM('pending', 'uploaded', 'processing', 'done', 'failed', 'aborted');--> statement-breakpoint
CREATE TABLE "karta"."jobs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"type" text NOT NULL,
	"status" "karta"."job_status" DEFAULT 'queued' NOT NULL,
	"progress" double precision DEFAULT 0 NOT NULL,
	"layer_id" uuid,
	"upload_id" uuid,
	"payload" jsonb NOT NULL,
	"result" jsonb,
	"error" text,
	"attempts" integer DEFAULT 0 NOT NULL,
	"hatchet_run_id" text,
	"created_by" uuid,
	"started_at" timestamp with time zone,
	"finished_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "karta"."uploads" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"storage_key" text NOT NULL,
	"filename" text NOT NULL,
	"size" bigint NOT NULL,
	"content_type" text NOT NULL,
	"status" "karta"."upload_status" DEFAULT 'pending' NOT NULL,
	"multipart_upload_id" text,
	"part_size" integer,
	"error" text,
	"uploaded_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "karta"."layers" ADD COLUMN "upload_id" uuid;--> statement-breakpoint
ALTER TABLE "karta"."jobs" ADD CONSTRAINT "jobs_layer_id_layers_id_fk" FOREIGN KEY ("layer_id") REFERENCES "karta"."layers"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "karta"."jobs" ADD CONSTRAINT "jobs_upload_id_uploads_id_fk" FOREIGN KEY ("upload_id") REFERENCES "karta"."uploads"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "karta"."jobs" ADD CONSTRAINT "jobs_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "karta"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "karta"."uploads" ADD CONSTRAINT "uploads_uploaded_by_users_id_fk" FOREIGN KEY ("uploaded_by") REFERENCES "karta"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "jobs_created_at_idx" ON "karta"."jobs" USING btree ("created_at");--> statement-breakpoint
CREATE INDEX "jobs_status_idx" ON "karta"."jobs" USING btree ("status");--> statement-breakpoint
CREATE INDEX "jobs_upload_id_idx" ON "karta"."jobs" USING btree ("upload_id");--> statement-breakpoint
CREATE UNIQUE INDEX "uploads_storage_key_key" ON "karta"."uploads" USING btree ("storage_key");--> statement-breakpoint
CREATE INDEX "uploads_created_at_idx" ON "karta"."uploads" USING btree ("created_at");--> statement-breakpoint
ALTER TABLE "karta"."layers" ADD CONSTRAINT "layers_upload_id_uploads_id_fk" FOREIGN KEY ("upload_id") REFERENCES "karta"."uploads"("id") ON DELETE set null ON UPDATE no action;