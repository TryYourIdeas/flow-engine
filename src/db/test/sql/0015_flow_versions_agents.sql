-- Flow versions, flow keys, agents table and flow_jobs retry columns (spec 9.1 and 9.4).
-- Order: flow_key (nullable) + unique -> versions table + indexes -> flow_jobs columns -> agents table
--        -> backfill (keys, then version 1 `published` per graph) -> flow_key NOT NULL.
-- flow_builder_graphs.definition is kept in this change; a later migration drops it.
-- flow_jobs.type is a plain text column: the new job types (publish, retire, cleanup) need no DDL.
-- Every statement is guarded (IF NOT EXISTS / existence checks / NOT EXISTS), so executing this file twice is a no-op.
ALTER TABLE "flow_builder_graphs" ADD COLUMN IF NOT EXISTS "flow_key" text;--> statement-breakpoint
ALTER TABLE "flow_builder_graphs" ADD COLUMN IF NOT EXISTS "archived_at" timestamp with time zone;--> statement-breakpoint
DO $$
BEGIN
	IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'flow_builder_graphs'::regclass AND conname = 'flow_builder_graphs_flow_key_unique') THEN
		ALTER TABLE "flow_builder_graphs" ADD CONSTRAINT "flow_builder_graphs_flow_key_unique" UNIQUE ("flow_key");
	END IF;
END $$;--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "flow_builder_graph_versions" (
	"graph_id" uuid NOT NULL,
	"version" integer NOT NULL,
	"status" text NOT NULL,
	"definition" jsonb NOT NULL,
	"publish_error" text,
	"created_by" uuid,
	"published_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"published_at" timestamp with time zone,
	"deprecated_at" timestamp with time zone,
	CONSTRAINT "flow_builder_graph_versions_pkey" PRIMARY KEY ("graph_id", "version"),
	CONSTRAINT "flow_versions_version_check" CHECK ("version" >= 1),
	CONSTRAINT "flow_versions_status_check" CHECK ("status" IN ('draft', 'publishing', 'publish_failed', 'published', 'deprecated')),
	CONSTRAINT "flow_versions_graph_id_fk" FOREIGN KEY ("graph_id") REFERENCES "flow_builder_graphs"("id") ON DELETE restrict ON UPDATE no action,
	CONSTRAINT "flow_versions_created_by_fk" FOREIGN KEY ("created_by") REFERENCES "users"("id") ON DELETE set null ON UPDATE no action,
	CONSTRAINT "flow_versions_published_by_fk" FOREIGN KEY ("published_by") REFERENCES "users"("id") ON DELETE set null ON UPDATE no action
);--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "flow_versions_one_published" ON "flow_builder_graph_versions" ("graph_id") WHERE "status" = 'published';--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "flow_versions_one_open" ON "flow_builder_graph_versions" ("graph_id") WHERE "status" IN ('draft', 'publishing', 'publish_failed');--> statement-breakpoint
ALTER TABLE "flow_jobs" ADD COLUMN IF NOT EXISTS "graph_version" integer;--> statement-breakpoint
ALTER TABLE "flow_jobs" ADD COLUMN IF NOT EXISTS "attempts" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "flow_jobs" ADD COLUMN IF NOT EXISTS "run_after" timestamp with time zone;--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "agents" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"graph_id" uuid NOT NULL,
	"graph_version" integer NOT NULL,
	"node_id" text NOT NULL,
	"name" text NOT NULL,
	"iam_name" text NOT NULL,
	"description" text NOT NULL,
	"profile_id" uuid,
	"profile_name" text NOT NULL,
	"app_ids" text[] DEFAULT '{}' NOT NULL,
	"status" text NOT NULL,
	"agent_id" text,
	"subject" text,
	"kid" text,
	"public_jwk" jsonb,
	"key_version" integer DEFAULT 1 NOT NULL,
	"error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"registered_at" timestamp with time zone,
	"retired_at" timestamp with time zone,
	CONSTRAINT "agents_status_check" CHECK ("status" IN ('pending', 'registered', 'retiring', 'retired', 'failed')),
	CONSTRAINT "agents_agent_id_unique" UNIQUE ("agent_id"),
	CONSTRAINT "agents_subject_unique" UNIQUE ("subject"),
	CONSTRAINT "agents_graph_node_unique" UNIQUE ("graph_id", "graph_version", "node_id"),
	CONSTRAINT "agents_profile_id_profiles_id_fk" FOREIGN KEY ("profile_id") REFERENCES "profiles"("id") ON DELETE set null ON UPDATE no action,
	CONSTRAINT "agents_graph_version_fk" FOREIGN KEY ("graph_id", "graph_version") REFERENCES "flow_builder_graph_versions"("graph_id", "version") ON DELETE restrict ON UPDATE no action
);--> statement-breakpoint
DO $$
DECLARE
	g RECORD;
BEGIN
	FOR g IN SELECT id FROM "flow_builder_graphs" WHERE "flow_key" IS NULL LOOP
		LOOP
			BEGIN
				UPDATE "flow_builder_graphs"
					SET "flow_key" = 'f' || substr(md5(random()::text || g.id::text || clock_timestamp()::text), 1, 5)
					WHERE id = g.id;
				EXIT;
			EXCEPTION WHEN unique_violation THEN
				NULL;
			END;
		END LOOP;
	END LOOP;
END $$;--> statement-breakpoint
INSERT INTO "flow_builder_graph_versions" ("graph_id", "version", "status", "definition", "created_by", "created_at", "updated_at", "published_at")
SELECT g."id", 1, 'published', g."definition", g."created_by", g."created_at", g."updated_at", g."updated_at"
FROM "flow_builder_graphs" g
WHERE NOT EXISTS (SELECT 1 FROM "flow_builder_graph_versions" v WHERE v."graph_id" = g."id");--> statement-breakpoint
ALTER TABLE "flow_builder_graphs" ALTER COLUMN "flow_key" SET NOT NULL;
