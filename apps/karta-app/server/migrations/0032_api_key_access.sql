-- API keys on /api (D-172): existing keys only read. The audit log keeps the name
-- and prefix of the key a change was made with (D-173).
CREATE TYPE "karta"."api_key_access" AS ENUM('read', 'write');--> statement-breakpoint
ALTER TABLE "karta"."api_keys" ADD COLUMN "access" "karta"."api_key_access" DEFAULT 'read' NOT NULL;--> statement-breakpoint
ALTER TABLE "karta"."audit_events" ADD COLUMN "key_name" text;--> statement-breakpoint
ALTER TABLE "karta"."audit_events" ADD COLUMN "key_prefix" text;--> statement-breakpoint
ALTER TABLE "karta"."api_keys" ADD CONSTRAINT "api_keys_write" CHECK ("karta"."api_keys"."access" = 'read' or ("karta"."api_keys"."kind" = 'personal' and "karta"."api_keys"."expires_at" is not null));