-- Reversals become unique per Stripe refund instead of per PaymentIntent, so
-- each partial refund of an end-user top-up books its own reversal. Reversals
-- without a refund id (the previous release) stay unique per PaymentIntent.
-- Prepare production BEFORE deploying, with psql in autocommit (CONCURRENTLY
-- cannot run in a transaction), in this order:
--
--   ALTER TABLE "wallet_ledger" ADD COLUMN IF NOT EXISTS "stripe_refund_id" text;
--   CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS "wallet_ledger_reversal_legacy_payment_intent_unique"
--     ON "wallet_ledger" ("stripe_payment_intent_id") WHERE "type" = 'reversal' AND "stripe_refund_id" IS NULL;
--   CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS "wallet_ledger_reversal_refund_unique"
--     ON "wallet_ledger" ("stripe_refund_id") WHERE "type" = 'reversal';
--   DROP INDEX CONCURRENTLY IF EXISTS "wallet_ledger_reversal_payment_intent_unique";
--
-- Then check pg_index.indisvalid; drop an INVALID index CONCURRENTLY and retry.
-- The statements below adopt that prepared column and indexes. Fresh databases
-- (dev, CI, self-hosted) run them inline.
ALTER TABLE "wallet_ledger" ADD COLUMN IF NOT EXISTS "stripe_refund_id" text;--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "wallet_ledger_reversal_legacy_payment_intent_unique" ON "wallet_ledger" ("stripe_payment_intent_id") WHERE "type" = 'reversal' AND "stripe_refund_id" IS NULL;--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "wallet_ledger_reversal_refund_unique" ON "wallet_ledger" ("stripe_refund_id") WHERE "type" = 'reversal';--> statement-breakpoint
-- migrate:contract the previous release writes reversals without a refund id, which the legacy index above keeps unique per PaymentIntent
DROP INDEX IF EXISTS "wallet_ledger_reversal_payment_intent_unique";