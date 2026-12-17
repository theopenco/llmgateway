CREATE TABLE "evaluation_dataset" (
	"id" text PRIMARY KEY,
	"project_id" text NOT NULL,
	"prompt_id" text NOT NULL,
	"name" text NOT NULL,
	"reviewed_by" text NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"expires_at" timestamp NOT NULL,
	"reference_log_ids" jsonb NOT NULL,
	"scorer" text NOT NULL,
	"max_drop" numeric NOT NULL
);
--> statement-breakpoint
CREATE TABLE "evaluation_experiment" (
	"id" text PRIMARY KEY,
	"dataset_id" text NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"expires_at" timestamp NOT NULL,
	"created_by" text NOT NULL,
	"baseline_version" integer NOT NULL,
	"candidate_version" integer NOT NULL,
	"rerun_of" text,
	"results" jsonb NOT NULL
);
--> statement-breakpoint
CREATE TABLE "evaluation_sample" (
	"id" text PRIMARY KEY,
	"experiment_id" text NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"next_attempt_at" timestamp DEFAULT now() NOT NULL,
	"expires_at" timestamp NOT NULL,
	"created_by" text NOT NULL,
	"reference_log_id" text NOT NULL,
	"log_id" text NOT NULL,
	"status" text DEFAULT 'queued' NOT NULL,
	"observation" jsonb,
	"finished_at" timestamp,
	CONSTRAINT "evaluation_sample_experiment_id_log_id_unique" UNIQUE("experiment_id","log_id")
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "evaluation_dataset_project_idx" ON "evaluation_dataset" ("project_id","created_at");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "evaluation_dataset_prompt_idx" ON "evaluation_dataset" ("prompt_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "evaluation_dataset_expiry_idx" ON "evaluation_dataset" ("expires_at");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "evaluation_experiment_dataset_idx" ON "evaluation_experiment" ("dataset_id","created_at");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "evaluation_experiment_expiry_idx" ON "evaluation_experiment" ("expires_at");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "evaluation_sample_queue_idx" ON "evaluation_sample" ("status","next_attempt_at");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "evaluation_sample_expiry_idx" ON "evaluation_sample" ("expires_at");--> statement-breakpoint
ALTER TABLE "evaluation_dataset" ADD CONSTRAINT "evaluation_dataset_project_id_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "project"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "evaluation_dataset" ADD CONSTRAINT "evaluation_dataset_prompt_id_prompt_id_fkey" FOREIGN KEY ("prompt_id") REFERENCES "prompt"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "evaluation_experiment" ADD CONSTRAINT "evaluation_experiment_dataset_id_evaluation_dataset_id_fkey" FOREIGN KEY ("dataset_id") REFERENCES "evaluation_dataset"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "evaluation_sample" ADD CONSTRAINT "evaluation_sample_experiment_id_evaluation_experiment_id_fkey" FOREIGN KEY ("experiment_id") REFERENCES "evaluation_experiment"("id") ON DELETE CASCADE;