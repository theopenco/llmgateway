CREATE TABLE "content_filter_hourly_score_stats" (
	"id" text PRIMARY KEY,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	"hour_timestamp" timestamp NOT NULL,
	"category" text NOT NULL,
	"classifier" text NOT NULL,
	"role" text NOT NULL,
	"internal_scope" text DEFAULT '' NOT NULL,
	"level" text NOT NULL,
	"score_buckets" integer[] NOT NULL,
	CONSTRAINT "content_filter_hourly_score_stats_bucket_unique" UNIQUE("hour_timestamp","category","classifier","role","internal_scope","level")
);
