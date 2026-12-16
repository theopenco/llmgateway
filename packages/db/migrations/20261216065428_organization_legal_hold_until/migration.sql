ALTER TABLE "organization" ADD COLUMN "legal_hold_until" timestamp;--> statement-breakpoint
-- Hold organizations whose flagged payloads were reported before this column.
-- Brief under the ALTER's lock: flagged payloads are a small table (deleted 90
-- days after flagging unless reported), and only reported rows qualify.
UPDATE "organization" SET "legal_hold_until" = "reported"."until"
FROM (
	SELECT "organization_id", max("reported_at") + interval '365 days' AS "until"
	FROM "content_filter_flagged_payload"
	WHERE "reported_at" IS NOT NULL
	GROUP BY "organization_id"
) AS "reported"
WHERE "organization"."id" = "reported"."organization_id" AND "reported"."until" > now();
