CREATE TABLE "organization_member_removal" (
	"id" text PRIMARY KEY,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	"organization_id" text NOT NULL,
	"user_id" text NOT NULL,
	"email" text NOT NULL,
	"source" text NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "organization_member_removal_organization_id_email_uidx" ON "organization_member_removal" ("organization_id","email");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "organization_member_removal_organization_id_user_id_idx" ON "organization_member_removal" ("organization_id","user_id");--> statement-breakpoint
ALTER TABLE "organization_member_removal" ADD CONSTRAINT "organization_member_removal_LdKRoUTBMHhd_fkey" FOREIGN KEY ("organization_id") REFERENCES "organization"("id") ON DELETE CASCADE;