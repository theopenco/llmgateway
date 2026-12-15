-- migrate:reviewed The hourly rollup fails with "integer out of range" once an hour's latency total passes 2^31 ms, so these columns must widen. Each table is rewritten once (one ALTER per table, not one per column) under ACCESS EXCLUSIVE; both hold one row per mapping or model, hour and mode. The worker's rollup is the only writer and retries the hour, readers are admin and cached public stats, and the previous release's int values fit bigint.
ALTER TABLE "model_history_hourly"
	ALTER COLUMN "total_duration" SET DATA TYPE bigint USING "total_duration"::bigint,
	ALTER COLUMN "total_time_to_first_token" SET DATA TYPE bigint USING "total_time_to_first_token"::bigint,
	ALTER COLUMN "total_time_to_first_reasoning_token" SET DATA TYPE bigint USING "total_time_to_first_reasoning_token"::bigint;--> statement-breakpoint
-- migrate:reviewed Same single rewrite for the mapping table; see above.
ALTER TABLE "model_provider_mapping_history_hourly"
	ALTER COLUMN "total_duration" SET DATA TYPE bigint USING "total_duration"::bigint,
	ALTER COLUMN "total_time_to_first_token" SET DATA TYPE bigint USING "total_time_to_first_token"::bigint,
	ALTER COLUMN "total_time_to_first_reasoning_token" SET DATA TYPE bigint USING "total_time_to_first_reasoning_token"::bigint;
