-- migrate:reviewed Wait for the busiest table first, while holding nothing, then take the others without waiting. Nullable columns and constant defaults need no rewrite or backfill.
LOCK TABLE "log" IN ACCESS EXCLUSIVE MODE;--> statement-breakpoint
LOCK TABLE "model_provider_mapping_history", "provider_key" IN ACCESS EXCLUSIVE MODE NOWAIT;--> statement-breakpoint
ALTER TABLE "log" ADD COLUMN "queued_at" timestamp;--> statement-breakpoint
ALTER TABLE "model_provider_mapping_history" ADD COLUMN "alert_excluded_logs_count" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "model_provider_mapping_history" ADD COLUMN "alert_excluded_client_errors_count" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "model_provider_mapping_history" ADD COLUMN "alert_excluded_gateway_errors_count" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "model_provider_mapping_history" ADD COLUMN "alert_excluded_upstream_errors_count" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "model_provider_mapping_history" ADD COLUMN "alert_excluded_retried_gateway_errors_count" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "model_provider_mapping_history" ADD COLUMN "alert_excluded_retried_upstream_errors_count" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "provider_key" ADD COLUMN "exclude_from_error_alerts" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "provider_key" ADD COLUMN "error_alert_exclusions" jsonb;