ALTER TABLE "image_hash_record" ADD COLUMN "media" text DEFAULT 'image' NOT NULL;--> statement-breakpoint
ALTER TABLE "image_hash_record" ADD COLUMN "sha1" text;