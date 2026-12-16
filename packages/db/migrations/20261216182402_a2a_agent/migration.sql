CREATE TABLE "a2a_agent" (
	"id" text PRIMARY KEY,
	"project_id" text NOT NULL,
	"agent_id" text NOT NULL,
	"card" json NOT NULL,
	"endpoint" text NOT NULL,
	"enabled" boolean DEFAULT false NOT NULL,
	"allowed_key_ids" text[] DEFAULT '{}'::text[] NOT NULL,
	"allowed_team_ids" text[] DEFAULT '{}'::text[] NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "a2a_agent_project_id_agent_id_unique" UNIQUE("project_id","agent_id")
);
--> statement-breakpoint
ALTER TABLE "a2a_agent" ADD CONSTRAINT "a2a_agent_project_id_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "project"("id") ON DELETE CASCADE;