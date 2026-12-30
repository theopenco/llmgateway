CREATE TABLE "provider_approval_history" (
	"id" text PRIMARY KEY,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"provider_company_id" text NOT NULL,
	"provider_id" text,
	"model_name" text,
	"subject_id" text NOT NULL,
	"type" text NOT NULL,
	"status" text NOT NULL,
	"requested_at" timestamp,
	"requested_by" text,
	"requested_by_platform" boolean DEFAULT false NOT NULL,
	"decided_at" timestamp,
	"withdrawn_by" text,
	"withdrawn_by_platform" boolean DEFAULT false NOT NULL,
	"decision_mode" text,
	"old_value" jsonb,
	"new_value" jsonb,
	"note" text,
	"request_note" text
);
--> statement-breakpoint
-- migrate:reviewed All existing tables gain nullable columns without defaults, scans or rewrites.
ALTER TABLE "provider_claim" ADD COLUMN "requested_by_platform" boolean;--> statement-breakpoint
ALTER TABLE "provider_price_filing" ADD COLUMN "history_old_value" jsonb;--> statement-breakpoint
ALTER TABLE "provider_price_filing" ADD COLUMN "requested_by_platform" boolean;--> statement-breakpoint
ALTER TABLE "provider_price_filing" ADD COLUMN "from_models_endpoint" boolean;--> statement-breakpoint
ALTER TABLE "provider_price_filing" ADD COLUMN "carrier_withdrawal" jsonb;--> statement-breakpoint
ALTER TABLE "provider_routing_filing" ADD COLUMN "previous_margin_percent" numeric;--> statement-breakpoint
ALTER TABLE "provider_routing_filing" ADD COLUMN "previous_discount_percent" numeric;--> statement-breakpoint
ALTER TABLE "provider_routing_filing" ADD COLUMN "requested_by_platform" boolean;--> statement-breakpoint
ALTER TABLE "provider_routing_filing" ADD COLUMN "carrier_withdrawal" jsonb;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "provider_approval_history_company_idx" ON "provider_approval_history" ("provider_company_id");--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "provider_approval_history_pending_subject_uidx" ON "provider_approval_history" ("provider_company_id","type","subject_id") WHERE status = 'pending';--> statement-breakpoint
-- migrate:reviewed The referencing table was just created and has no rows to validate.
ALTER TABLE "provider_approval_history" ADD CONSTRAINT "provider_approval_history_19GlBFDf0SiO_fkey" FOREIGN KEY ("provider_company_id") REFERENCES "provider_company"("id") ON DELETE CASCADE;