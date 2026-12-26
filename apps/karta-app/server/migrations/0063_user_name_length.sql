-- A name could once be longer than the API takes, past the panel. It is shortened
-- first: a row that breaks the rule below could not be changed at all.
UPDATE "karta"."users" SET "name" = left("name", 100) WHERE char_length("name") > 100;--> statement-breakpoint
ALTER TABLE "karta"."users" ADD CONSTRAINT "users_name_length" CHECK (char_length("karta"."users"."name") <= 100);