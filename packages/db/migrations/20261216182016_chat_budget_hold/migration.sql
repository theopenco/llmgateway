CREATE TABLE "chat_budget_hold" (
	"log_id" text,
	"scope" text,
	"api_key_id" text NOT NULL,
	"amount" numeric NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"settled_at" timestamp,
	CONSTRAINT "chat_budget_hold_pkey" PRIMARY KEY("log_id","scope")
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "chat_budget_hold_key_idx" ON "chat_budget_hold" ("api_key_id","scope");--> statement-breakpoint
-- migrate:reviewed The referencing table is new and empty; no existing rows need validation.
ALTER TABLE "chat_budget_hold" ADD CONSTRAINT "chat_budget_hold_api_key_id_api_key_id_fkey" FOREIGN KEY ("api_key_id") REFERENCES "api_key"("id") ON DELETE CASCADE;