-- migrate:reviewed metadata-only ADD COLUMNs (nullable / constant default), no rewrite; locks are brief and bounded by lock_timeout.
-- IF NOT EXISTS: the reverted #4661 shipped these exact columns as 20261015081217_provider_key_alerts, which deployments may have applied.
ALTER TABLE "organization" ADD COLUMN IF NOT EXISTS "provider_key_alert_settings" json;--> statement-breakpoint
ALTER TABLE "provider_key_hourly_stats" ADD COLUMN IF NOT EXISTS "retried_gateway_error_count" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "provider_key_hourly_stats" ADD COLUMN IF NOT EXISTS "retried_upstream_error_count" integer DEFAULT 0 NOT NULL;