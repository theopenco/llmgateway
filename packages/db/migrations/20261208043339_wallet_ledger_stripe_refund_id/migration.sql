-- Reversals become unique per Stripe refund instead of per PaymentIntent, so
-- each partial refund of an end-user top-up books its own reversal. Prepare
-- production BEFORE deploying, with psql in autocommit (CONCURRENTLY cannot run
-- in a transaction):
--
--   ALTER TABLE "wallet_ledger" ADD COLUMN IF NOT EXISTS "stripe_refund_id" text;
--   CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS "wallet_ledger_reversal_refund_unique"
--     ON "wallet_ledger" ("stripe_refund_id") WHERE "type" = 'reversal';
--   DROP INDEX CONCURRENTLY IF EXISTS "wallet_ledger_reversal_payment_intent_unique";
--
-- Then check pg_index.indisvalid; drop an INVALID index CONCURRENTLY and retry.
-- The statements below adopt that prepared column and index. Fresh databases
-- (dev, CI, self-hosted) run them inline.
-- migrate:contract the previous release only catches 23505 from this index and re-checks for an existing reversal first
DROP INDEX IF EXISTS "wallet_ledger_reversal_payment_intent_unique";--> statement-breakpoint
ALTER TABLE "wallet_ledger" ADD COLUMN IF NOT EXISTS "stripe_refund_id" text;--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "wallet_ledger_reversal_refund_unique" ON "wallet_ledger" ("stripe_refund_id") WHERE "type" = 'reversal';