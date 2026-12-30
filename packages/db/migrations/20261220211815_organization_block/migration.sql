CREATE TABLE "organization_block" (
	"id" text PRIMARY KEY,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"organization_id" text NOT NULL,
	"category" text NOT NULL,
	"internal_comment" text NOT NULL,
	"customer_reason" text,
	"source" text NOT NULL,
	"blocked_by_user_id" text,
	"parent_block_id" text,
	"deactivated_user_ids" text[] DEFAULT '{}'::text[] NOT NULL,
	"unblocked_at" timestamp,
	"unblocked_by_user_id" text,
	"unblock_comment" text
);
--> statement-breakpoint
CREATE TABLE "organization_note" (
	"id" text PRIMARY KEY,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"organization_id" text NOT NULL,
	"author_user_id" text,
	"category" text,
	"body" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "sign_in_record" (
	"id" text PRIMARY KEY,
	"user_id" text NOT NULL,
	"ip_address" text NOT NULL,
	"user_agent" text DEFAULT '' NOT NULL,
	"first_seen_at" timestamp DEFAULT now() NOT NULL,
	"last_seen_at" timestamp DEFAULT now() NOT NULL,
	"flagged_at" timestamp,
	"flag_source" text,
	"flag_matched_user_id" text,
	"flag_reviewed_at" timestamp,
	"flag_reviewed_by_user_id" text
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "organization_block_organization_id_idx" ON "organization_block" ("organization_id","created_at");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "organization_block_parent_block_id_idx" ON "organization_block" ("parent_block_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "organization_note_organization_id_idx" ON "organization_note" ("organization_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "sign_in_record_user_ip_ua_idx" ON "sign_in_record" ("user_id","ip_address","user_agent");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "sign_in_record_ip_address_idx" ON "sign_in_record" ("ip_address");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "sign_in_record_last_seen_at_idx" ON "sign_in_record" ("last_seen_at");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "sign_in_record_flagged_at_idx" ON "sign_in_record" ("flagged_at") WHERE flagged_at is not null;--> statement-breakpoint
ALTER TABLE "organization_block" ADD CONSTRAINT "organization_block_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "organization_note" ADD CONSTRAINT "organization_note_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "sign_in_record" ADD CONSTRAINT "sign_in_record_user_id_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "user"("id") ON DELETE CASCADE;