CREATE TABLE "image_hash_record" (
	"id" text PRIMARY KEY,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"request_id" text NOT NULL,
	"organization_id" text NOT NULL,
	"project_id" text NOT NULL,
	"api_key_id" text NOT NULL,
	"endpoint" text NOT NULL,
	"direction" text NOT NULL,
	"image_index" integer NOT NULL,
	"sha256" text,
	"md5" text,
	"pdq" text,
	"pdq_quality" integer,
	"url_sha256" text,
	"mime_type" text,
	"bytes" integer,
	"skipped" text
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "image_hash_record_created_at_idx" ON "image_hash_record" ("created_at");