-- Two first sign-ins at the same moment could leave a person with their account
-- twice: the first one stays. An account that two people share stops the index
-- below, as only an admin can tell whose it is.
DELETE FROM "karta"."accounts" a USING "karta"."accounts" b
WHERE a.provider_id = b.provider_id AND a.user_id = b.user_id
  AND (b.created_at, b.id) < (a.created_at, a.id);--> statement-breakpoint
-- The provider's tokens are not kept any more (D-194).
UPDATE "karta"."accounts" SET access_token = NULL, refresh_token = NULL, id_token = NULL,
  access_token_expires_at = NULL, refresh_token_expires_at = NULL
WHERE provider_id <> 'credential';--> statement-breakpoint
-- The id of an OpenID Connect account now starts with the issuer. SQL doesn't
-- know it: these are marked, and karta-app puts it there when it starts.
UPDATE "karta"."accounts" SET account_id = '0.5 ' || account_id
WHERE provider_id = 'oidc';--> statement-breakpoint
CREATE UNIQUE INDEX "accounts_provider_account_idx" ON "karta"."accounts" USING btree ("provider_id","account_id");--> statement-breakpoint
CREATE UNIQUE INDEX "accounts_provider_user_idx" ON "karta"."accounts" USING btree ("provider_id","user_id");