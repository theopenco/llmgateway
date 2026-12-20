CREATE TABLE "provider_inference_proof" (
	"id" text PRIMARY KEY,
	"draft_model_id" text NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"completed_at" timestamp,
	"checkpoint" text NOT NULL,
	"commitment" text NOT NULL,
	"probe_count" integer NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"proof_latency_ms" integer,
	"verdict" text
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "provider_inference_proof_draft_idx" ON "provider_inference_proof" ("draft_model_id","created_at");--> statement-breakpoint
ALTER TABLE "provider_inference_proof" ADD CONSTRAINT "provider_inference_proof_Rbq7hJQqcQUq_fkey" FOREIGN KEY ("draft_model_id") REFERENCES "provider_draft_model"("id") ON DELETE CASCADE;