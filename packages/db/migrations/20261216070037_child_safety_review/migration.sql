CREATE TABLE "child_safety_review_case" (
	"id" text PRIMARY KEY,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	"organization_id" text NOT NULL,
	"status" text DEFAULT 'open' NOT NULL,
	"hit_count" integer DEFAULT 0 NOT NULL,
	"first_seen_at" timestamp NOT NULL,
	"last_seen_at" timestamp NOT NULL,
	"max_score" real,
	"top_request_id" text,
	"auto_suspended" boolean DEFAULT false NOT NULL,
	"suspended_at" timestamp,
	"reviewers_alerted_at" timestamp,
	"owners_notified_at" timestamp,
	"resolved_at" timestamp,
	"resolved_by_user_id" text,
	"resolution_note" text
);
--> statement-breakpoint
CREATE TABLE "child_safety_review_hit" (
	"id" text PRIMARY KEY,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"case_id" text NOT NULL,
	"organization_id" text NOT NULL,
	"source" text NOT NULL,
	"trigger" text NOT NULL,
	"request_id" text NOT NULL,
	"project_id" text,
	"api_key_id" text,
	"endpoint" text,
	"provider" text,
	"model" text,
	"score" real,
	"details" jsonb
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "child_safety_review_case_open_org_idx" ON "child_safety_review_case" ("organization_id") WHERE status = 'open';--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "child_safety_review_case_status_last_seen_idx" ON "child_safety_review_case" ("status","last_seen_at");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "child_safety_review_hit_case_created_at_idx" ON "child_safety_review_hit" ("case_id","created_at");--> statement-breakpoint
ALTER TABLE "child_safety_review_hit" ADD CONSTRAINT "child_safety_review_hit_CeFJQfHj4mEL_fkey" FOREIGN KEY ("case_id") REFERENCES "child_safety_review_case"("id") ON DELETE CASCADE;