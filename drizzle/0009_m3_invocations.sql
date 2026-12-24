CREATE TABLE "agent_invocations" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"run_id" uuid NOT NULL,
	"attempt_id" uuid NOT NULL,
	"node_id" text NOT NULL,
	"input" jsonb NOT NULL,
	"output" jsonb,
	"status" text DEFAULT 'STARTED' NOT NULL,
	"error" text,
	"started_at" timestamp with time zone DEFAULT now() NOT NULL,
	"completed_at" timestamp with time zone,
	"parent_id" uuid,
	"origin_tool_id" uuid,
	"agent_id" uuid,
	"agent_version_id" uuid,
	"kind" text NOT NULL,
	CONSTRAINT "agent_invocation_history" UNIQUE("tenant_id","run_id","id"),
	CONSTRAINT "agent_invocation_identity" UNIQUE("tenant_id","run_id","attempt_id","id"),
	CONSTRAINT "agent_invocation_kind" CHECK (("agent_invocations"."kind" = 'entry' AND "agent_invocations"."parent_id" IS NULL AND "agent_invocations"."origin_tool_id" IS NULL)
    OR ("agent_invocations"."kind" = 'delegation' AND "agent_invocations"."parent_id" IS NOT NULL AND "agent_invocations"."origin_tool_id" IS NOT NULL)),
	CONSTRAINT "agent_invocation_status" CHECK ("agent_invocations"."status" IN ('STARTED','COMPLETED','FAILED','UNKNOWN')
    AND ("agent_invocations"."status" = 'STARTED') = ("agent_invocations"."completed_at" IS NULL))
);
--> statement-breakpoint
CREATE TABLE "model_invocations" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"run_id" uuid NOT NULL,
	"attempt_id" uuid NOT NULL,
	"node_id" text NOT NULL,
	"input" jsonb NOT NULL,
	"output" jsonb,
	"status" text DEFAULT 'STARTED' NOT NULL,
	"error" text,
	"started_at" timestamp with time zone DEFAULT now() NOT NULL,
	"completed_at" timestamp with time zone,
	"parent_id" uuid NOT NULL,
	"model" text NOT NULL,
	"response_id" text,
	"input_tokens" integer,
	"output_tokens" integer,
	"total_tokens" integer,
	CONSTRAINT "model_invocation_history" UNIQUE("tenant_id","run_id","id"),
	CONSTRAINT "model_invocation_status" CHECK ("model_invocations"."status" IN ('STARTED','COMPLETED','FAILED','UNKNOWN')
    AND ("model_invocations"."status" = 'STARTED') = ("model_invocations"."completed_at" IS NULL)),
	CONSTRAINT "model_invocation_usage" CHECK ("model_invocations"."input_tokens" >= 0 AND "model_invocations"."output_tokens" >= 0 AND "model_invocations"."total_tokens" >= 0)
);
--> statement-breakpoint
CREATE TABLE "tool_invocations" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"run_id" uuid NOT NULL,
	"attempt_id" uuid NOT NULL,
	"node_id" text NOT NULL,
	"input" jsonb NOT NULL,
	"output" jsonb,
	"status" text DEFAULT 'STARTED' NOT NULL,
	"error" text,
	"started_at" timestamp with time zone DEFAULT now() NOT NULL,
	"completed_at" timestamp with time zone,
	"parent_id" uuid NOT NULL,
	"tool_id" uuid,
	"server_id" uuid,
	"name" text NOT NULL,
	"call_id" text,
	"retry_safety" text NOT NULL,
	"operation_id" uuid,
	"retry_of" uuid,
	"binding_hash" text,
	CONSTRAINT "tool_invocation_identity" UNIQUE("tenant_id","run_id","attempt_id","id"),
	CONSTRAINT "tool_invocation_operation" UNIQUE("tenant_id","run_id","id"),
	CONSTRAINT "tool_invocation_identity_shape" CHECK (("tool_invocations"."tool_id" IS NULL) = ("tool_invocations"."server_id" IS NULL)
    AND ("tool_invocations"."retry_of" IS NULL OR "tool_invocations"."operation_id" = "tool_invocations"."retry_of")
    AND ("tool_invocations"."operation_id" IS NULL OR "tool_invocations"."operation_id" = coalesce("tool_invocations"."retry_of", "tool_invocations"."id"))),
	CONSTRAINT "tool_invocation_status" CHECK ("tool_invocations"."status" IN ('STARTED','COMPLETED','FAILED','UNKNOWN')
    AND ("tool_invocations"."status" = 'STARTED') = ("tool_invocations"."completed_at" IS NULL))
);
--> statement-breakpoint
ALTER TABLE "tools" ADD CONSTRAINT "tools_tenant_identity" UNIQUE("tenant_id","id");--> statement-breakpoint
ALTER TABLE "dispatch_outbox" ADD COLUMN "policy" jsonb DEFAULT '{"max_attempts":3,"max_suspensions":0,"attempt_timeout_ms":30000,"retry_base_ms":250,"retry_cap_ms":2000}'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "agent_invocations" ADD CONSTRAINT "agent_invocation_attempt" FOREIGN KEY ("tenant_id","run_id","attempt_id") REFERENCES "public"."run_attempts"("tenant_id","run_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_invocations" ADD CONSTRAINT "agent_invocation_parent" FOREIGN KEY ("tenant_id","run_id","attempt_id","parent_id") REFERENCES "public"."agent_invocations"("tenant_id","run_id","attempt_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_invocations" ADD CONSTRAINT "agent_invocation_origin" FOREIGN KEY ("tenant_id","run_id","attempt_id","origin_tool_id") REFERENCES "public"."tool_invocations"("tenant_id","run_id","attempt_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "model_invocations" ADD CONSTRAINT "model_invocation_parent" FOREIGN KEY ("tenant_id","run_id","attempt_id","parent_id") REFERENCES "public"."agent_invocations"("tenant_id","run_id","attempt_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tool_invocations" ADD CONSTRAINT "tool_invocation_parent" FOREIGN KEY ("tenant_id","run_id","attempt_id","parent_id") REFERENCES "public"."agent_invocations"("tenant_id","run_id","attempt_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tool_invocations" ADD CONSTRAINT "tool_invocation_tool" FOREIGN KEY ("tenant_id","tool_id") REFERENCES "public"."tools"("tenant_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tool_invocations" ADD CONSTRAINT "tool_invocation_server" FOREIGN KEY ("tenant_id","server_id") REFERENCES "public"."mcp_servers"("tenant_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tool_invocations" ADD CONSTRAINT "tool_invocation_retry" FOREIGN KEY ("tenant_id","run_id","retry_of") REFERENCES "public"."tool_invocations"("tenant_id","run_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
