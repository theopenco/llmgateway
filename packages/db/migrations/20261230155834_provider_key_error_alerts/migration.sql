LOCK TABLE "provider_key" IN ACCESS EXCLUSIVE MODE NOWAIT;--> statement-breakpoint
ALTER TABLE "provider_key" ADD COLUMN "exclude_from_error_alerts" boolean DEFAULT false NOT NULL;