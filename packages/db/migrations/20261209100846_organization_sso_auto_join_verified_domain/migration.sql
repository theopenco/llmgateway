ALTER TABLE "organization" ADD COLUMN "sso_auto_join_verified_domain" text;--> statement-breakpoint
-- Grandfather existing auto-join domains like existing SSO connections were:
-- they were set by enterprise orgs before proof existed, and live sign-ins
-- depend on them. Proof is bound to this exact domain, so a later change made
-- without proof (including by the previous release during rollout) is not
-- trusted. Only domains set from now on need DNS proof.
UPDATE "organization" SET "sso_auto_join_verified_domain" = "sso_auto_join_domain" WHERE "sso_auto_join_domain" IS NOT NULL;