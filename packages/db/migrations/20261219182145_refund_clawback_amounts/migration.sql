-- migrate:reviewed two tables, each a nullable column with no default: metadata-only, no rewrite or scan
ALTER TABLE "transaction" ADD COLUMN "referral_clawback" numeric;--> statement-breakpoint
ALTER TABLE "wallet_ledger" ADD COLUMN "margin_clawback" numeric;--> statement-breakpoint
ALTER TABLE "wallet_ledger" ADD COLUMN "bonus_clawback" numeric;