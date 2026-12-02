ALTER TABLE "organization" ADD COLUMN "enterprise_features" text[];
--> statement-breakpoint
-- Existing enterprise orgs keep every feature that exists today. The list is
-- explicit, so features added later are not granted automatically.
UPDATE "organization"
SET "enterprise_features" = ARRAY['sso', 'access_control', 'audit_logs', 'analytics', 'guardrails', 'compliance', 'data_retention', 'data_streams', 'master_keys', 'custom_providers', 'advanced_routing', 'skills', 'enterprise_models']
WHERE "plan" = 'enterprise';