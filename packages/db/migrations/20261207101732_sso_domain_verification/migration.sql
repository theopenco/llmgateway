-- Grandfather every existing org connection: until now registration stamped
-- domain_verified = true without DNS proof, and existing logins depend on it.
-- Only new connections and newly added domains require DNS verification. Runs
-- before the ALTERs so the row updates don't hold their ACCESS EXCLUSIVE lock.
UPDATE "sso_provider" SET "domain_verified" = true WHERE "organization_id" IS NOT NULL AND "domain_verified" = false;--> statement-breakpoint
ALTER TABLE "sso_provider" ADD COLUMN "pending_domains" text;--> statement-breakpoint
ALTER TABLE "sso_provider" ADD COLUMN "domain_verification_token" text;
