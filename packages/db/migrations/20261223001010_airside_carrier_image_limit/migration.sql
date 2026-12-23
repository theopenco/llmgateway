ALTER TABLE "provider_draft_model" ADD COLUMN "carrier_max_chat_input_images" integer;--> statement-breakpoint
ALTER TABLE "provider_draft_model" ADD COLUMN "image_limit_verification_id" text;--> statement-breakpoint
ALTER TABLE "provider_draft_model" ADD COLUMN "image_limit_fingerprint" text;