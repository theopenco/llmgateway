CREATE TABLE "inference_payment" (
	"nonce" text PRIMARY KEY,
	"proof_digest" text NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"organization_id" text NOT NULL,
	"project_id" text NOT NULL,
	"api_key_id" text NOT NULL,
	"log_id" text NOT NULL,
	"payer" text NOT NULL,
	"pay_to" text NOT NULL,
	"network" text NOT NULL,
	"asset" text NOT NULL,
	"amount" numeric NOT NULL,
	"expires_at" timestamp NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"transaction_hash" text UNIQUE
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "inference_payment_status_created_at_idx" ON "inference_payment" ("status","created_at");