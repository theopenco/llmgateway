ALTER TABLE "content_filter_flagged_payload" ADD COLUMN "image_hashes" jsonb;--> statement-breakpoint
ALTER TABLE "content_filter_flagged_payload" ADD COLUMN "images_ciphertext" text;