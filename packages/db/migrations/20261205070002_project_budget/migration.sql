ALTER TABLE "project" ADD COLUMN "usage_limit" numeric;--> statement-breakpoint
ALTER TABLE "project" ADD COLUMN "period_usage_limit" numeric;--> statement-breakpoint
ALTER TABLE "project" ADD COLUMN "period_usage_duration_value" integer;--> statement-breakpoint
ALTER TABLE "project" ADD COLUMN "period_usage_duration_unit" text;