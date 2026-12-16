CREATE TABLE "app_oauth_grant" (
	"api_key_id" text PRIMARY KEY,
	"key_hash" text NOT NULL,
	"access_token_hash" text NOT NULL UNIQUE,
	"client_id" text NOT NULL,
	"redirect_uri" text NOT NULL,
	"scope" text NOT NULL,
	"model" text NOT NULL,
	"project_id" text NOT NULL,
	"organization_id" text NOT NULL,
	"user_id" text NOT NULL,
	"membership_id" text NOT NULL,
	"expires_at" timestamp NOT NULL,
	"requests_remaining" integer NOT NULL
);
--> statement-breakpoint
ALTER TABLE "app_oauth_grant" ADD CONSTRAINT "app_oauth_grant_api_key_id_api_key_id_fkey" FOREIGN KEY ("api_key_id") REFERENCES "api_key"("id") ON DELETE CASCADE;