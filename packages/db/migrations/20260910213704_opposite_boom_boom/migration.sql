ALTER TABLE "model_provider_mapping" ADD COLUMN "quantization" text;--> statement-breakpoint
ALTER TABLE "provider_draft_model" ADD COLUMN "quantization" text;
--> statement-breakpoint
-- No-op: set quantization on a fixed list of named model and provider listings; model- and provider-specific data does not belong in migrations.
SELECT 1;
--> statement-breakpoint
UPDATE "model_provider_mapping" AS mapping
SET "quantization" = draft.quantization
FROM "provider_draft_model" AS draft
WHERE mapping.source = 'airside'
  AND mapping.model_id = draft.model_name
  AND mapping.provider_id = draft.provider_id
  AND draft.status = 'active';
