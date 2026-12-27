CREATE TABLE "mcp_egress_origins" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"origin" text NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "mcp_egress_origins_origin_unique" UNIQUE("origin"),
	CONSTRAINT "mcp_egress_origins_origin_valid" CHECK (length("mcp_egress_origins"."origin") BETWEEN 1 AND 512)
);
--> statement-breakpoint
ALTER TABLE "tools" ADD COLUMN "idempotency_key_supported" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "tools" ADD CONSTRAINT "tools_idempotency_key_valid" CHECK (NOT "tools"."idempotency_key_supported" OR "tools"."type" = 'mcp');