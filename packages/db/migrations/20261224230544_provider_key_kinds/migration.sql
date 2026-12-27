-- "Applies to" is now only a list of organization kinds. A shared credential for
-- all organizations serves every kind while its provider has no credential for
-- a single kind, so it gets the full list and serves exactly what it did. With
-- such a credential the fallback depends on each request, which no list can
-- express: those providers keep the old rule until an admin saves their kinds.
-- Dedicated and internal-only credentials take no list.
-- migrate:reviewed rewrites a handful of operator-managed rows by a condition
-- that holds on every install; no ALTER, so only those rows are locked.
UPDATE "provider_key" AS "key"
SET "audience" = ARRAY['default', 'enterprise', 'plans']
WHERE "key"."managed"
	AND "key"."audience" IS NULL
	AND "key"."variant" = 'default'
	AND coalesce(cardinality("key"."dedicated_organization_ids"), 0) = 0
	AND "key"."traffic_scope" <> 'internal'
	AND coalesce("key"."status", 'active') IN ('active', 'inactive')
	AND NOT EXISTS (
		SELECT 1
		FROM "provider_key" AS "other"
		WHERE "other"."managed"
			AND "other"."provider" = "key"."provider"
			AND coalesce(cardinality("other"."dedicated_organization_ids"), 0) = 0
			AND (
				(
					"other"."audience" IS NULL
					AND "other"."variant" <> 'default'
					AND coalesce("other"."status", 'active') IN ('active', 'inactive')
				)
				OR (
					"other"."audience" && ARRAY['enterprise', 'plans']
					AND coalesce("other"."status", 'active') = 'active'
				)
			)
	);
