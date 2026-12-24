CREATE TYPE "karta"."attachment_import_file_reason" AS ENUM('no_feature', 'several', 'over_limit', 'existing', 'repeated');--> statement-breakpoint
CREATE TYPE "karta"."attachment_import_file_status" AS ENUM('found', 'unusable', 'matched', 'unmatched', 'added', 'skipped', 'refused');--> statement-breakpoint
CREATE TYPE "karta"."attachment_import_status" AS ENUM('uploading', 'reading', 'preview', 'importing', 'done', 'stopped', 'failed', 'undone');--> statement-breakpoint
CREATE TYPE "karta"."attachment_import_way" AS ENUM('name_has_value', 'folder_has_value', 'field_has_name');--> statement-breakpoint
CREATE TABLE "karta"."attachment_import_files" (
	"import_id" uuid NOT NULL,
	"n" integer NOT NULL,
	"path" text NOT NULL,
	"size" bigint NOT NULL,
	"content_hash" text,
	"value_names" text[] NOT NULL,
	"folder_names" text[] NOT NULL,
	"file_names" text[] NOT NULL,
	"status" "karta"."attachment_import_file_status" DEFAULT 'found' NOT NULL,
	"reason" "karta"."attachment_import_file_reason",
	"problem" text,
	"feature_id" text,
	CONSTRAINT "attachment_import_files_import_id_n_pk" PRIMARY KEY("import_id","n")
);
--> statement-breakpoint
CREATE TABLE "karta"."attachment_imports" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"layer_id" uuid NOT NULL,
	"source_table" text NOT NULL,
	"id_column" text NOT NULL,
	"upload_id" uuid,
	"filename" text NOT NULL,
	"status" "karta"."attachment_import_status" DEFAULT 'uploading' NOT NULL,
	"field" text,
	"way" "karta"."attachment_import_way",
	"error" text,
	"created_by" uuid,
	"finished_at" timestamp with time zone,
	"undone_at" timestamp with time zone,
	"undone_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "karta"."attachments" ADD COLUMN "content_hash" text;--> statement-breakpoint
ALTER TABLE "karta"."attachments" ADD COLUMN "import_id" uuid;--> statement-breakpoint
ALTER TABLE "karta"."uploads" ADD COLUMN "for_attachments" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "karta"."attachment_import_files" ADD CONSTRAINT "attachment_import_files_import_id_attachment_imports_id_fk" FOREIGN KEY ("import_id") REFERENCES "karta"."attachment_imports"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "karta"."attachment_imports" ADD CONSTRAINT "attachment_imports_layer_id_layers_id_fk" FOREIGN KEY ("layer_id") REFERENCES "karta"."layers"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "karta"."attachment_imports" ADD CONSTRAINT "attachment_imports_upload_id_uploads_id_fk" FOREIGN KEY ("upload_id") REFERENCES "karta"."uploads"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "karta"."attachment_imports" ADD CONSTRAINT "attachment_imports_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "karta"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "karta"."attachment_imports" ADD CONSTRAINT "attachment_imports_undone_by_users_id_fk" FOREIGN KEY ("undone_by") REFERENCES "karta"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "attachment_imports_layer_created_idx" ON "karta"."attachment_imports" USING btree ("layer_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "attachment_imports_layer_active_key" ON "karta"."attachment_imports" USING btree ("layer_id") WHERE "karta"."attachment_imports"."status" in ('uploading', 'reading', 'preview', 'importing');--> statement-breakpoint
ALTER TABLE "karta"."attachments" ADD CONSTRAINT "attachments_import_id_attachment_imports_id_fk" FOREIGN KEY ("import_id") REFERENCES "karta"."attachment_imports"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "attachments_import_idx" ON "karta"."attachments" USING btree ("import_id") WHERE "karta"."attachments"."import_id" is not null;