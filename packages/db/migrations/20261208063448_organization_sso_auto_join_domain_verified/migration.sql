ALTER TABLE "organization" ADD COLUMN "sso_auto_join_domain_verified" boolean DEFAULT false NOT NULL;--> statement-breakpoint
-- Grandfather existing auto-join domains like existing SSO connections were:
-- they were set by enterprise orgs before proof existed, and live sign-ins
-- depend on them. Only domains set from now on need DNS proof.
UPDATE "organization" SET "sso_auto_join_domain_verified" = true WHERE "sso_auto_join_domain" IS NOT NULL;