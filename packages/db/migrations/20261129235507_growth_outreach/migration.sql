CREATE TABLE "growth_campaign" (
	"id" text PRIMARY KEY,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	"name" text NOT NULL,
	"channel" text NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"goal" text,
	"owner_email" text,
	"utm_campaign" text,
	"sequence" json DEFAULT '[]' NOT NULL,
	"playbook_key" text UNIQUE
);
--> statement-breakpoint
CREATE TABLE "growth_prospect" (
	"id" text PRIMARY KEY,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	"campaign_id" text,
	"channel" text NOT NULL,
	"name" text NOT NULL,
	"url" text,
	"category" text,
	"contact_name" text,
	"contact_email" text,
	"audience_size" integer,
	"status" text DEFAULT 'new' NOT NULL,
	"priority" text DEFAULT 'medium' NOT NULL,
	"sequence_step" integer DEFAULT 0 NOT NULL,
	"last_contacted_at" timestamp,
	"next_follow_up_at" timestamp,
	"replied_at" timestamp,
	"won_at" timestamp,
	"cost" numeric,
	"owner_email" text,
	"notes" text,
	"crm_account_id" text,
	"external_key" text UNIQUE
);
--> statement-breakpoint
CREATE TABLE "growth_send" (
	"id" text PRIMARY KEY,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"prospect_id" text,
	"campaign_id" text,
	"attempted_at" timestamp DEFAULT now() NOT NULL,
	"mode" text NOT NULL,
	"step" integer,
	"idempotency_key" text UNIQUE,
	"message_id" text
);
--> statement-breakpoint
CREATE TABLE "growth_touch" (
	"id" text PRIMARY KEY,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"prospect_id" text NOT NULL,
	"kind" text NOT NULL,
	"step" integer,
	"subject" text,
	"body" text,
	"author_email" text,
	"message_id" text,
	"event_id" text
);
--> statement-breakpoint
CREATE INDEX "growth_prospect_status_idx" ON "growth_prospect" ("channel","status");--> statement-breakpoint
CREATE INDEX "growth_prospect_follow_up_idx" ON "growth_prospect" ("next_follow_up_at") WHERE next_follow_up_at IS NOT NULL;--> statement-breakpoint
CREATE INDEX "growth_prospect_campaign_id_idx" ON "growth_prospect" ("campaign_id");--> statement-breakpoint
CREATE UNIQUE INDEX "growth_prospect_campaign_email_idx" ON "growth_prospect" ("campaign_id","contact_email") WHERE campaign_id IS NOT NULL AND contact_email IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "growth_prospect_unassigned_email_idx" ON "growth_prospect" ("contact_email") WHERE campaign_id IS NULL AND contact_email IS NOT NULL;--> statement-breakpoint
CREATE INDEX "growth_send_attempted_at_idx" ON "growth_send" ("attempted_at");--> statement-breakpoint
CREATE INDEX "growth_touch_prospect_id_idx" ON "growth_touch" ("prospect_id","created_at");--> statement-breakpoint
CREATE INDEX "growth_touch_created_at_idx" ON "growth_touch" ("created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "growth_touch_message_id_idx" ON "growth_touch" ("message_id") WHERE message_id IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "growth_touch_event_id_idx" ON "growth_touch" ("event_id") WHERE event_id IS NOT NULL;--> statement-breakpoint
ALTER TABLE "growth_prospect" ADD CONSTRAINT "growth_prospect_campaign_id_growth_campaign_id_fkey" FOREIGN KEY ("campaign_id") REFERENCES "growth_campaign"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "growth_send" ADD CONSTRAINT "growth_send_prospect_id_growth_prospect_id_fkey" FOREIGN KEY ("prospect_id") REFERENCES "growth_prospect"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "growth_send" ADD CONSTRAINT "growth_send_campaign_id_growth_campaign_id_fkey" FOREIGN KEY ("campaign_id") REFERENCES "growth_campaign"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "growth_touch" ADD CONSTRAINT "growth_touch_prospect_id_growth_prospect_id_fkey" FOREIGN KEY ("prospect_id") REFERENCES "growth_prospect"("id") ON DELETE CASCADE;