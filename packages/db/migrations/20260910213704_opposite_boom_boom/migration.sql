ALTER TABLE "model_provider_mapping" ADD COLUMN "quantization" text;--> statement-breakpoint
ALTER TABLE "provider_draft_model" ADD COLUMN "quantization" text;
-- No-op from here: set quantization on named providers' Airside listings, provider data that does not belong in migrations.
