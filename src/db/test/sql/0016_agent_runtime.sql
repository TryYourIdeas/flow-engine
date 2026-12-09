ALTER TABLE "agents" ADD COLUMN "prompt_id" uuid;--> statement-breakpoint
ALTER TABLE "agents" ADD COLUMN "prompt_version" integer;--> statement-breakpoint
ALTER TABLE "agents" ADD COLUMN "llm_config_id" uuid;--> statement-breakpoint
ALTER TABLE "agents" ADD COLUMN "llm_base_url" text;--> statement-breakpoint
ALTER TABLE "agents" ADD COLUMN "llm_model" text;