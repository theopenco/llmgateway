CREATE TABLE "chat_budget_hold" (
	"attempt_id" text,
	"scope" text,
	"api_key_id" text NOT NULL,
	"amount" numeric NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"settled_at" timestamp,
	CONSTRAINT "chat_budget_hold_pkey" PRIMARY KEY("attempt_id","scope")
);
--> statement-breakpoint
CREATE TABLE "chat_budget_release" (
	"attempt_id" text PRIMARY KEY,
	"api_key_id" text NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "chat_budget_hold_settled_period_idx" ON "chat_budget_hold" ("settled_at") WHERE "scope" = 'period' and "settled_at" is not null;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "chat_budget_hold_key_idx" ON "chat_budget_hold" ("api_key_id","scope");--> statement-breakpoint
-- migrate:reviewed The referencing table is new and empty; the nullable log column has no default or backfill.
ALTER TABLE "chat_budget_hold" ADD CONSTRAINT "chat_budget_hold_api_key_id_api_key_id_fkey" FOREIGN KEY ("api_key_id") REFERENCES "api_key"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "log" ADD COLUMN "chat_budget_attempt_id" text;