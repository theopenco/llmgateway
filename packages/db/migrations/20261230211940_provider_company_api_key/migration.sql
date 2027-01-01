CREATE TABLE "provider_company_api_key" (
	"id" text PRIMARY KEY,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	"provider_company_id" text NOT NULL,
	"name" text NOT NULL,
	"token_hash" text NOT NULL UNIQUE,
	"token_masked" text NOT NULL,
	"access" text DEFAULT 'read' NOT NULL,
	"expires_at" timestamp,
	"last_used_at" timestamp,
	"created_by" text,
	"revoked_at" timestamp,
	"revoked_by" text
);
--> statement-breakpoint
CREATE TABLE "provider_company_api_write" (
	"id" text PRIMARY KEY,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"provider_company_id" text NOT NULL,
	"api_key_id" text,
	"user_id" text,
	"request_id" text NOT NULL,
	"action" text NOT NULL,
	"resource_id" text,
	"filing_id" text,
	"changes" jsonb,
	"status_code" integer
);
--> statement-breakpoint
-- migrate:reviewed Existing tables gain nullable columns, and one flag with a constant default: no scan, no rewrite.
ALTER TABLE "provider_approval_history" ADD COLUMN "listing_id" text;--> statement-breakpoint
ALTER TABLE "provider_approval_history" ADD COLUMN "requested_via_api_key_id" text;--> statement-breakpoint
ALTER TABLE "provider_approval_history" ADD COLUMN "withdrawn_via_api_key_id" text;--> statement-breakpoint
ALTER TABLE "provider_approval_history" ADD COLUMN "decided_by_user_id" text;--> statement-breakpoint
ALTER TABLE "provider_claim" ADD COLUMN "auto_approve_api_fares" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "provider_price_filing" ADD COLUMN "requested_via_api_key_id" text;--> statement-breakpoint
ALTER TABLE "provider_routing_filing" ADD COLUMN "requested_via_api_key_id" text;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "provider_company_api_key_company_idx" ON "provider_company_api_key" ("provider_company_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "provider_company_api_write_company_created_idx" ON "provider_company_api_write" ("provider_company_id","created_at");--> statement-breakpoint
ALTER TABLE "provider_company_api_key" ADD CONSTRAINT "provider_company_api_key_PlaMJFRggwXO_fkey" FOREIGN KEY ("provider_company_id") REFERENCES "provider_company"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "provider_company_api_key" ADD CONSTRAINT "provider_company_api_key_created_by_user_id_fkey" FOREIGN KEY ("created_by") REFERENCES "user"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "provider_company_api_key" ADD CONSTRAINT "provider_company_api_key_revoked_by_user_id_fkey" FOREIGN KEY ("revoked_by") REFERENCES "user"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "provider_company_api_write" ADD CONSTRAINT "provider_company_api_write_tTuWjKodsaOm_fkey" FOREIGN KEY ("provider_company_id") REFERENCES "provider_company"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "provider_company_api_write" ADD CONSTRAINT "provider_company_api_write_pvetg6CYPoik_fkey" FOREIGN KEY ("api_key_id") REFERENCES "provider_company_api_key"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "provider_company_api_write" ADD CONSTRAINT "provider_company_api_write_user_id_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "user"("id") ON DELETE SET NULL;