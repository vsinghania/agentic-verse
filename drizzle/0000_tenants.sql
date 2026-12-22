CREATE TABLE "tenants" (
	"id" uuid PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"limits" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"retention_policy" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "tenants_name_nonempty" CHECK ("tenants"."name" ~ '[^[:space:]]'),
	CONSTRAINT "tenants_status_valid" CHECK ("tenants"."status" IN ('active', 'disabled')),
	CONSTRAINT "tenants_limits_object" CHECK (jsonb_typeof("tenants"."limits") = 'object'),
	CONSTRAINT "tenants_retention_policy_object" CHECK (jsonb_typeof("tenants"."retention_policy") = 'object')
);
