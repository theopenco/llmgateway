CREATE TABLE "credit_balance_alert" (
	"id" text PRIMARY KEY,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	"organization_id" text NOT NULL,
	"threshold" numeric NOT NULL,
	"fired_at" timestamp,
	"epoch" integer DEFAULT 0 NOT NULL,
	"claimed_at" timestamp,
	"claim_token" text,
	"pending_balance" numeric,
	"last_alerted_at" timestamp,
	"last_alerted_balance" numeric,
	CONSTRAINT "credit_balance_alert_organization_id_threshold_unique" UNIQUE("organization_id","threshold")
);
--> statement-breakpoint
ALTER TABLE "organization" ADD COLUMN "credit_alert_recipients" text[];--> statement-breakpoint
ALTER TABLE "credit_balance_alert" ADD CONSTRAINT "credit_balance_alert_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organization"("id") ON DELETE CASCADE;