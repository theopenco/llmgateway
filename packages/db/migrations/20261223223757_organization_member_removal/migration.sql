CREATE TABLE "organization_member_removal" (
	"id" text PRIMARY KEY,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	"organization_id" text NOT NULL,
	"user_id" text,
	"mailbox_hash" text NOT NULL,
	"external_id_hash" text,
	"source" text NOT NULL,
	"removed_at" timestamp NOT NULL,
	"ended_at" timestamp,
	"reported_at" timestamp
);
--> statement-breakpoint
CREATE TABLE "user_other_mailbox" (
	"id" text PRIMARY KEY,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"user_id" text NOT NULL,
	"organization_id" text,
	"mailbox_hash" text NOT NULL,
	CONSTRAINT "user_other_mailbox_user_id_organization_id_mailbox_unique" UNIQUE NULLS NOT DISTINCT("user_id","organization_id","mailbox_hash")
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "organization_member_removal_organization_id_mailbox_uidx" ON "organization_member_removal" ("organization_id","mailbox_hash");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "organization_member_removal_organization_id_user_id_idx" ON "organization_member_removal" ("organization_id","user_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "organization_member_removal_organization_id_external_id_idx" ON "organization_member_removal" ("organization_id","external_id_hash");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "user_other_mailbox_organization_id_idx" ON "user_other_mailbox" ("organization_id");--> statement-breakpoint
ALTER TABLE "organization_member_removal" ADD CONSTRAINT "organization_member_removal_LdKRoUTBMHhd_fkey" FOREIGN KEY ("organization_id") REFERENCES "organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "user_other_mailbox" ADD CONSTRAINT "user_other_mailbox_user_id_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "user"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "user_other_mailbox" ADD CONSTRAINT "user_other_mailbox_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organization"("id") ON DELETE CASCADE;