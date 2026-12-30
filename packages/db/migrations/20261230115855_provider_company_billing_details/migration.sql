CREATE TABLE "provider_company_billing_details" (
	"id" text PRIMARY KEY,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	"provider_company_id" text NOT NULL,
	"updated_by" text,
	"legal_name" text NOT NULL,
	"address_line1" text NOT NULL,
	"address_line2" text,
	"city" text NOT NULL,
	"state" text,
	"postal_code" text,
	"country" text NOT NULL,
	"payment_method" text NOT NULL,
	"bank_location" text NOT NULL,
	"account_holder_name" text NOT NULL,
	"bank_name" text NOT NULL,
	"account_type" text,
	"routing_number" text,
	"swift_bic" text,
	"bank_address" text,
	"intermediary_bank_name" text,
	"intermediary_swift_bic" text,
	"account_number_kind" text NOT NULL,
	"account_number_ciphertext" text NOT NULL,
	"account_number_last4" text NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "provider_company_billing_details_company_uidx" ON "provider_company_billing_details" ("provider_company_id");--> statement-breakpoint
ALTER TABLE "provider_company_billing_details" ADD CONSTRAINT "provider_company_billing_details_udlrAGUGuzwc_fkey" FOREIGN KEY ("provider_company_id") REFERENCES "provider_company"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "provider_company_billing_details" ADD CONSTRAINT "provider_company_billing_details_updated_by_user_id_fkey" FOREIGN KEY ("updated_by") REFERENCES "user"("id") ON DELETE SET NULL;