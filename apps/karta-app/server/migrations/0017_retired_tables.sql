CREATE TABLE "karta"."retired_tables" (
	"schema_name" text NOT NULL,
	"table_name" text NOT NULL,
	"layer_id" uuid,
	"job_id" uuid,
	"retired_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "retired_tables_schema_name_table_name_pk" PRIMARY KEY("schema_name","table_name")
);
