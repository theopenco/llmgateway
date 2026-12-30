LOCK TABLE "provider_key" IN ACCESS EXCLUSIVE MODE NOWAIT;--> statement-breakpoint
CREATE TABLE "error_alert_excluded_log" (
	"log_id" text PRIMARY KEY,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"used_model" text NOT NULL
);
--> statement-breakpoint
ALTER TABLE "provider_key" ADD COLUMN "exclude_from_error_alerts" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "provider_key" ADD COLUMN "error_alert_exclusions" jsonb;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "error_alert_excluded_log_created_at_idx" ON "error_alert_excluded_log" ("created_at");