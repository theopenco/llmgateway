CREATE TABLE "child_safety_hourly_stats" (
	"id" text PRIMARY KEY,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	"hour_timestamp" timestamp NOT NULL,
	"organization_id" text NOT NULL,
	"tier" text NOT NULL,
	"media" text DEFAULT '' NOT NULL,
	"kind" text DEFAULT '' NOT NULL,
	"source" text DEFAULT '' NOT NULL,
	"match_type" text DEFAULT '' NOT NULL,
	"confirmed" boolean DEFAULT false NOT NULL,
	"action" text NOT NULL,
	"count" integer DEFAULT 0 NOT NULL,
	CONSTRAINT "child_safety_hourly_stats_bucket_unique" UNIQUE("hour_timestamp","organization_id","tier","media","kind","source","match_type","confirmed","action")
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "child_safety_hourly_stats_ts_idx" ON "child_safety_hourly_stats" ("hour_timestamp");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "child_safety_hourly_stats_org_ts_idx" ON "child_safety_hourly_stats" ("organization_id","hour_timestamp");