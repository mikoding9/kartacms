CREATE TYPE "karta"."delivery_status" AS ENUM('pending', 'delivered', 'failed');--> statement-breakpoint
CREATE TYPE "karta"."schedule_every" AS ENUM('hour', 'day', 'week');--> statement-breakpoint
CREATE TYPE "karta"."schedule_status" AS ENUM('running', 'ok', 'unchanged', 'failed', 'cancelled');--> statement-breakpoint
CREATE TABLE "karta"."layer_schedules" (
	"layer_id" uuid PRIMARY KEY NOT NULL,
	"url" text,
	"header_name" text,
	"secret_ciphertext" "bytea",
	"address_by_admin" boolean DEFAULT false NOT NULL,
	"every" "karta"."schedule_every",
	"at_minute" smallint DEFAULT 0 NOT NULL,
	"at_hour" smallint DEFAULT 0 NOT NULL,
	"on_weekday" smallint DEFAULT 1 NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"next_run_at" timestamp with time zone,
	"run_requested_at" timestamp with time zone,
	"run_id" uuid,
	"run_seen_at" timestamp with time zone,
	"last_run_at" timestamp with time zone,
	"last_ended_at" timestamp with time zone,
	"last_status" "karta"."schedule_status",
	"last_error" text,
	"failures" integer DEFAULT 0 NOT NULL,
	"job_id" uuid,
	"file_upload_id" uuid,
	"etag" text,
	"last_modified" text,
	"content_sha256" text,
	"set_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "layer_schedules_at_minute" CHECK ("karta"."layer_schedules"."at_minute" between 0 and 59),
	CONSTRAINT "layer_schedules_at_hour" CHECK ("karta"."layer_schedules"."at_hour" between 0 and 23),
	CONSTRAINT "layer_schedules_on_weekday" CHECK ("karta"."layer_schedules"."on_weekday" between 1 and 7),
	CONSTRAINT "layer_schedules_header" CHECK (("karta"."layer_schedules"."header_name" is null) = ("karta"."layer_schedules"."secret_ciphertext" is null) and ("karta"."layer_schedules"."header_name" is null or "karta"."layer_schedules"."url" is not null))
);
--> statement-breakpoint
CREATE TABLE "karta"."webhook_deliveries" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"webhook_id" uuid NOT NULL,
	"event" text NOT NULL,
	"subject_id" uuid,
	"payload" jsonb NOT NULL,
	"status" "karta"."delivery_status" DEFAULT 'pending' NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"next_attempt_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_attempt_at" timestamp with time zone,
	"response_status" integer,
	"error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "karta"."webhooks" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" text NOT NULL,
	"url" text NOT NULL,
	"secret_ciphertext" "bytea" NOT NULL,
	"events" text[] NOT NULL,
	"layer_ids" uuid[],
	"enabled" boolean DEFAULT true NOT NULL,
	"failing_since" timestamp with time zone,
	"stopped_at" timestamp with time zone,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "karta"."uploads" ADD COLUMN "schedule_layer_id" uuid;--> statement-breakpoint
ALTER TABLE "karta"."layer_schedules" ADD CONSTRAINT "layer_schedules_layer_id_layers_id_fk" FOREIGN KEY ("layer_id") REFERENCES "karta"."layers"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "karta"."layer_schedules" ADD CONSTRAINT "layer_schedules_job_id_jobs_id_fk" FOREIGN KEY ("job_id") REFERENCES "karta"."jobs"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "karta"."layer_schedules" ADD CONSTRAINT "layer_schedules_set_by_users_id_fk" FOREIGN KEY ("set_by") REFERENCES "karta"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "karta"."webhook_deliveries" ADD CONSTRAINT "webhook_deliveries_webhook_id_webhooks_id_fk" FOREIGN KEY ("webhook_id") REFERENCES "karta"."webhooks"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "karta"."webhooks" ADD CONSTRAINT "webhooks_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "karta"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "layer_schedules_next_run_at_idx" ON "karta"."layer_schedules" USING btree ("next_run_at") WHERE "karta"."layer_schedules"."enabled";--> statement-breakpoint
CREATE INDEX "uploads_schedule_layer_id_idx" ON "karta"."uploads" USING btree ("schedule_layer_id") WHERE "karta"."uploads"."schedule_layer_id" is not null;--> statement-breakpoint
CREATE INDEX "webhook_deliveries_due_idx" ON "karta"."webhook_deliveries" USING btree ("next_attempt_at") WHERE "karta"."webhook_deliveries"."status" = 'pending';--> statement-breakpoint
CREATE INDEX "webhook_deliveries_webhook_id_created_at_idx" ON "karta"."webhook_deliveries" USING btree ("webhook_id","created_at");--> statement-breakpoint
CREATE INDEX "webhook_deliveries_created_at_idx" ON "karta"."webhook_deliveries" USING btree ("created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "webhook_deliveries_waiting_key" ON "karta"."webhook_deliveries" USING btree ("webhook_id","subject_id") WHERE "karta"."webhook_deliveries"."event" = 'layer.data_changed' and "karta"."webhook_deliveries"."status" = 'pending' and "karta"."webhook_deliveries"."attempts" = 0;