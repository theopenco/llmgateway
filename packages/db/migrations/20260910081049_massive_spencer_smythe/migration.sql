ALTER TABLE "provider_price_filing" ADD COLUMN "region_prices" jsonb;
-- No-op from here: deleted stale regional rows next to Airside listings once, listing data that does not belong in migrations.
