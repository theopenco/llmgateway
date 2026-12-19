CREATE TABLE "abuse_report" (
	"id" text PRIMARY KEY,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	"category" text NOT NULL,
	"description" text NOT NULL,
	"request_id" text,
	"api_key_prefix" text,
	"url" text,
	"reporter_email" text,
	"ip_address" text,
	"user_agent" text,
	"notified_at" timestamp,
	"status" text DEFAULT 'new' NOT NULL,
	"notes" text,
	"updated_by_user_id" text
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "abuse_report_status_created_at_idx" ON "abuse_report" ("status","created_at");--> statement-breakpoint
ALTER TABLE "abuse_report" ADD CONSTRAINT "abuse_report_updated_by_user_id_user_id_fkey" FOREIGN KEY ("updated_by_user_id") REFERENCES "user"("id") ON DELETE SET NULL;