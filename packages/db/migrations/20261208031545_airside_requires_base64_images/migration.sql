-- migrate:reviewed metadata-only ADD COLUMNs (nullable / constant default); each lock is held for milliseconds
ALTER TABLE "model_provider_mapping" ADD COLUMN "requires_base64_images" boolean;--> statement-breakpoint
ALTER TABLE "provider_draft_model" ADD COLUMN "requires_base64_images" boolean DEFAULT false NOT NULL;