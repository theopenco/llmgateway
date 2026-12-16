CREATE TABLE "log_feedback" (
	"id" text PRIMARY KEY,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	"project_id" text NOT NULL,
	"log_id" text NOT NULL,
	"user_id" text NOT NULL,
	"value" double precision NOT NULL,
	"weight" double precision DEFAULT 1 NOT NULL,
	"metadata" jsonb DEFAULT '{}' NOT NULL,
	CONSTRAINT "log_feedback_value_check" CHECK ("value" between -1 and 1),
	CONSTRAINT "log_feedback_weight_check" CHECK ("weight" > 0 and "weight" <= 1)
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "log_feedback_log_user_unique" ON "log_feedback" ("log_id","user_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "log_feedback_project_id_idx" ON "log_feedback" ("project_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "log_feedback_user_id_idx" ON "log_feedback" ("user_id");--> statement-breakpoint
ALTER TABLE "log_feedback" ADD CONSTRAINT "log_feedback_project_id_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "project"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "log_feedback" ADD CONSTRAINT "log_feedback_log_id_log_id_fkey" FOREIGN KEY ("log_id") REFERENCES "log"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "log_feedback" ADD CONSTRAINT "log_feedback_user_id_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "user"("id") ON DELETE CASCADE;