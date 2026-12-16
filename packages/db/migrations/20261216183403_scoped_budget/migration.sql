CREATE TABLE "scoped_budget" (
	"id" text PRIMARY KEY,
	"organization_id" text NOT NULL,
	"api_key_id" text,
	"name" text NOT NULL,
	"usage_limit" numeric NOT NULL,
	"usage" numeric DEFAULT '0' NOT NULL,
	"period" text,
	"period_started_at" timestamp,
	"backup_model" text,
	"reservation_id" text,
	"reserved_at" timestamp,
	CONSTRAINT "scoped_budget_amounts" CHECK ("usage_limit" >= 0 AND "usage" >= 0)
);
--> statement-breakpoint
ALTER TABLE "api_key" ADD COLUMN "budget_scopes" json;--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "scoped_budget_tag_idx" ON "scoped_budget" ("organization_id","name") WHERE "api_key_id" IS NULL;--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "scoped_budget_model_idx" ON "scoped_budget" ("api_key_id","name");--> statement-breakpoint
-- migrate:reviewed The referencing table is new and empty; no existing rows need validation.
ALTER TABLE "scoped_budget" ADD CONSTRAINT "scoped_budget_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organization"("id") ON DELETE CASCADE;--> statement-breakpoint
-- migrate:reviewed The referencing table is new and empty; no existing rows need validation.
ALTER TABLE "scoped_budget" ADD CONSTRAINT "scoped_budget_api_key_id_api_key_id_fkey" FOREIGN KEY ("api_key_id") REFERENCES "api_key"("id") ON DELETE CASCADE;