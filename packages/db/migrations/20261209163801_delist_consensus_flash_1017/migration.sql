-- Delist Consensus Protocol's DeepSeek V4.1 Flash 1017 listing, which also
-- surfaced under the virtual "deepseek-v4.1-flash-latest" alias. Mirrors
-- delistAirsideListing(reason "admin"); the carrier can request a relist.
-- The draft update runs first so its row lock serializes concurrent filings.
UPDATE "provider_draft_model"
SET "status" = 'delisted', "delisted_at" = now(), "delist_reason" = 'admin', "paused_at" = NULL, "updated_at" = now()
WHERE "provider_id" = 'consensusprotocol' AND "model_name" = 'deepseek-v4.1-flash-1017' AND "status" = 'active';
--> statement-breakpoint
UPDATE "provider_price_filing"
SET "status" = 'rejected', "review_note" = 'Model delisted by LLM Gateway', "reviewed_at" = now(), "updated_at" = now()
WHERE "status" = 'pending' AND "draft_model_id" IN (
	SELECT "id" FROM "provider_draft_model"
	WHERE "provider_id" = 'consensusprotocol' AND "model_name" = 'deepseek-v4.1-flash-1017' AND "status" = 'delisted'
);
--> statement-breakpoint
DELETE FROM "provider_routing_settings"
WHERE "provider_id" = 'consensusprotocol' AND "model_id" = 'deepseek-v4.1-flash-1017';
--> statement-breakpoint
UPDATE "provider_routing_filing"
SET "status" = 'rejected', "review_note" = 'Model delisted by LLM Gateway', "reviewed_at" = now(), "updated_at" = now()
WHERE "provider_id" = 'consensusprotocol' AND "model_id" = 'deepseek-v4.1-flash-1017' AND "status" = 'pending';
--> statement-breakpoint
DELETE FROM "model_provider_mapping"
WHERE "provider_id" = 'consensusprotocol' AND "model_id" = 'deepseek-v4.1-flash-1017' AND "source" = 'airside';
