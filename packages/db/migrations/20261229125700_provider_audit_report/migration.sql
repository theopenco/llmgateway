CREATE TABLE "provider_audit_report" (
	"id" text PRIMARY KEY,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"provider_claim_id" text NOT NULL,
	"kind" text NOT NULL,
	"file_name" text NOT NULL,
	"size" integer NOT NULL,
	"content" bytea NOT NULL,
	"uploaded_by" text,
	CONSTRAINT "provider_audit_report_claim_kind_unique" UNIQUE("provider_claim_id","kind")
);
--> statement-breakpoint
ALTER TABLE "provider_audit_report" ADD CONSTRAINT "provider_audit_report_provider_claim_id_provider_claim_id_fkey" FOREIGN KEY ("provider_claim_id") REFERENCES "provider_claim"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "provider_audit_report" ADD CONSTRAINT "provider_audit_report_uploaded_by_user_id_fkey" FOREIGN KEY ("uploaded_by") REFERENCES "user"("id") ON DELETE SET NULL;