CREATE TABLE "content_filter_verdict" (
	"hour_timestamp" timestamp NOT NULL,
	"organization_id" text NOT NULL,
	"project_id" text NOT NULL,
	"request_id" text NOT NULL,
	"classifier" text NOT NULL,
	"role" text NOT NULL,
	"used_model" text NOT NULL,
	"used_provider" text NOT NULL,
	"api_key_id" text NOT NULL,
	"created_at" timestamp NOT NULL,
	"first_for_request" boolean NOT NULL,
	"internal_scope" text NOT NULL,
	"level" text NOT NULL,
	"violation" boolean NOT NULL,
	"blocked" boolean NOT NULL,
	"moderation_failed" boolean NOT NULL,
	"duration_ms" bigint,
	"classifier_duration_ms" double precision,
	"classifier_requests" integer,
	"image_duration_ms" double precision,
	"matched_categories" jsonb,
	"category_scores" jsonb,
	"moderation_errors" jsonb
);
--> statement-breakpoint
CREATE UNIQUE INDEX "content_filter_verdict_key_idx" ON "content_filter_verdict" ("hour_timestamp","organization_id","project_id","request_id","classifier","role","used_model","used_provider");