CREATE TABLE "log_settlement" (
	"log_id" text PRIMARY KEY,
	"settled_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX "log_settlement_settled_at_idx" ON "log_settlement" ("settled_at");