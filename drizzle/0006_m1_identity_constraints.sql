DROP INDEX "agents_list";--> statement-breakpoint
DROP INDEX "credentials_tenant_binding";--> statement-breakpoint
DROP INDEX "credentials_subject_binding";--> statement-breakpoint
DROP INDEX "credentials_list";--> statement-breakpoint
DROP INDEX "mcp_servers_list";--> statement-breakpoint
ALTER TABLE "instruction_policies" ALTER COLUMN "id" SET DEFAULT uuidv7();--> statement-breakpoint
ALTER TABLE "mcp_servers" ALTER COLUMN "id" SET DEFAULT uuidv7();--> statement-breakpoint
ALTER TABLE "subjects" ALTER COLUMN "id" SET DEFAULT uuidv7();--> statement-breakpoint
ALTER TABLE "tenant_api_keys" ALTER COLUMN "id" SET DEFAULT uuidv7();--> statement-breakpoint
ALTER TABLE "tools" ALTER COLUMN "id" SET DEFAULT uuidv7();--> statement-breakpoint
ALTER TABLE "credentials" ADD CONSTRAINT "credentials_scope_binding_unique" UNIQUE NULLS NOT DISTINCT("tenant_id","subject_id","binding_key");