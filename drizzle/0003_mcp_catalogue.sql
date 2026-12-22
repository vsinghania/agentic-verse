CREATE TABLE "mcp_servers" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"name" text NOT NULL,
	"endpoint_url" text NOT NULL,
	"transport" text DEFAULT 'streamable_http' NOT NULL,
	"auth_scope" text NOT NULL,
	"auth_mechanism" text,
	"credential_id" uuid,
	"discovery_subject_id" uuid,
	"binding_key" text,
	"revision" integer DEFAULT 1 NOT NULL,
	"discovered_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "mcp_servers_tenant_identity" UNIQUE("tenant_id","id"),
	CONSTRAINT "mcp_servers_transport_valid" CHECK ("mcp_servers"."transport" = 'streamable_http'),
	CONSTRAINT "mcp_servers_revision_valid" CHECK ("mcp_servers"."revision" > 0),
	CONSTRAINT "mcp_servers_auth_valid" CHECK ((
    ("mcp_servers"."auth_scope" = 'none' AND "mcp_servers"."auth_mechanism" IS NULL AND "mcp_servers"."credential_id" IS NULL
      AND "mcp_servers"."discovery_subject_id" IS NULL AND "mcp_servers"."binding_key" IS NULL)
    OR
    ("mcp_servers"."auth_scope" = 'tenant' AND "mcp_servers"."auth_mechanism" IS NOT NULL AND "mcp_servers"."credential_id" IS NOT NULL
      AND "mcp_servers"."discovery_subject_id" IS NULL AND "mcp_servers"."binding_key" IS NULL)
    OR
    ("mcp_servers"."auth_scope" = 'subject' AND "mcp_servers"."auth_mechanism" IS NOT NULL AND "mcp_servers"."credential_id" IS NULL
      AND "mcp_servers"."discovery_subject_id" IS NOT NULL AND "mcp_servers"."binding_key" IS NOT NULL)
  ) AND ("mcp_servers"."auth_mechanism" IS NULL OR "mcp_servers"."auth_mechanism" IN ('bearer', 'api_key')))
);
--> statement-breakpoint
CREATE TABLE "tools" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"type" text NOT NULL,
	"mcp_server_id" uuid,
	"native_name" text NOT NULL,
	"description" text,
	"input_schema" jsonb NOT NULL,
	"output_schema" jsonb,
	"retry_safety" text DEFAULT 'unknown' NOT NULL,
	"available" boolean DEFAULT true NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "tools_server_native_name" UNIQUE("tenant_id","mcp_server_id","native_name"),
	CONSTRAINT "tools_type_valid" CHECK (("tools"."type" = 'mcp' AND "tools"."mcp_server_id" IS NOT NULL)
    OR ("tools"."type" = 'built_in' AND "tools"."mcp_server_id" IS NULL)),
	CONSTRAINT "tools_retry_safety_valid" CHECK ("tools"."retry_safety" IN ('read_only', 'idempotent', 'non_idempotent', 'unknown')),
	CONSTRAINT "tools_input_schema_object" CHECK (jsonb_typeof("tools"."input_schema") = 'object'),
	CONSTRAINT "tools_output_schema_object" CHECK ("tools"."output_schema" IS NULL OR jsonb_typeof("tools"."output_schema") = 'object')
);
--> statement-breakpoint
ALTER TABLE "mcp_servers" ADD CONSTRAINT "mcp_servers_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mcp_servers" ADD CONSTRAINT "mcp_servers_credential_tenant_fk" FOREIGN KEY ("tenant_id","credential_id") REFERENCES "public"."credentials"("tenant_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mcp_servers" ADD CONSTRAINT "mcp_servers_subject_tenant_fk" FOREIGN KEY ("tenant_id","discovery_subject_id") REFERENCES "public"."subjects"("tenant_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tools" ADD CONSTRAINT "tools_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tools" ADD CONSTRAINT "tools_mcp_server_tenant_fk" FOREIGN KEY ("tenant_id","mcp_server_id") REFERENCES "public"."mcp_servers"("tenant_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "mcp_servers_list" ON "mcp_servers" USING btree ("tenant_id","id");--> statement-breakpoint
CREATE INDEX "tools_list" ON "tools" USING btree ("tenant_id","id");