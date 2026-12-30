CREATE TABLE "organization_member_history" (
	"id" text PRIMARY KEY,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	"organization_id" text NOT NULL,
	"user_id" text NOT NULL,
	"mailbox_hashes" text[] NOT NULL,
	"pushed_mailbox_hashes" text[],
	"external_id_hash" text,
	"source" text,
	"removed_at" timestamp,
	"ended_at" timestamp,
	"reported_at" timestamp,
	CONSTRAINT "organization_member_history_organization_id_user_id_unique" UNIQUE("organization_id","user_id")
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "organization_member_history_user_id_idx" ON "organization_member_history" ("user_id");--> statement-breakpoint
ALTER TABLE "organization_member_history" ADD CONSTRAINT "organization_member_history_gFgsK7d8WbLZ_fkey" FOREIGN KEY ("organization_id") REFERENCES "organization"("id") ON DELETE CASCADE;