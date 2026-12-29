CREATE TABLE "channel_bot" (
	"id" text PRIMARY KEY,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"owner_id" text NOT NULL,
	"platform" text NOT NULL,
	"team_id" text NOT NULL,
	"channel_id" text NOT NULL,
	"label" text NOT NULL,
	"encrypted_webhook" text NOT NULL,
	"alert_provider_id" text
);
--> statement-breakpoint
CREATE TABLE "channel_bot_link" (
	"id" text PRIMARY KEY,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"bot_id" text NOT NULL,
	"actor_id" text NOT NULL,
	"user_id" text NOT NULL,
	"api_key_id" text NOT NULL,
	"encrypted_token" text NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "channel_bot_destination" ON "channel_bot" ("platform","team_id","channel_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "channel_bot_owner" ON "channel_bot" ("owner_id");--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "channel_bot_link_actor" ON "channel_bot_link" ("bot_id","actor_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "channel_bot_link_user" ON "channel_bot_link" ("user_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "channel_bot_link_key" ON "channel_bot_link" ("api_key_id");--> statement-breakpoint
-- migrate:reviewed Both bot tables are new and empty; previous releases do not access them.
ALTER TABLE "channel_bot" ADD CONSTRAINT "channel_bot_owner_id_user_id_fkey" FOREIGN KEY ("owner_id") REFERENCES "user"("id") ON DELETE CASCADE;--> statement-breakpoint
-- migrate:reviewed Both bot tables are new and empty; previous releases do not access them.
ALTER TABLE "channel_bot_link" ADD CONSTRAINT "channel_bot_link_bot_id_channel_bot_id_fkey" FOREIGN KEY ("bot_id") REFERENCES "channel_bot"("id") ON DELETE CASCADE;--> statement-breakpoint
-- migrate:reviewed Both bot tables are new and empty; previous releases do not access them.
ALTER TABLE "channel_bot_link" ADD CONSTRAINT "channel_bot_link_user_id_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "user"("id") ON DELETE CASCADE;--> statement-breakpoint
-- migrate:reviewed Both bot tables are new and empty; previous releases do not access them.
ALTER TABLE "channel_bot_link" ADD CONSTRAINT "channel_bot_link_api_key_id_api_key_id_fkey" FOREIGN KEY ("api_key_id") REFERENCES "api_key"("id") ON DELETE CASCADE;