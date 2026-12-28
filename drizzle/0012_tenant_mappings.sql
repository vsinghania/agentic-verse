CREATE TABLE "tenant_mappings" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"target_product" text NOT NULL,
	"target_tenant_id" text NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"configuration" jsonb NOT NULL,
	"encrypted_credentials" text NOT NULL,
	"encryption_key_id" text NOT NULL,
	"revision" bigint DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "tenant_mappings_tenant_product_unique" UNIQUE("tenant_id","target_product"),
	CONSTRAINT "tenant_mappings_product_target_unique" UNIQUE("target_product","target_tenant_id"),
	CONSTRAINT "tenant_mappings_product_valid" CHECK ("tenant_mappings"."target_product" IN ('el_capitan')),
	CONSTRAINT "tenant_mappings_target_valid" CHECK (length("tenant_mappings"."target_tenant_id") BETWEEN 1 AND 128),
	CONSTRAINT "tenant_mappings_status_valid" CHECK ("tenant_mappings"."status" IN ('active', 'disabled')),
	CONSTRAINT "tenant_mappings_revision_positive" CHECK ("tenant_mappings"."revision" > 0),
	CONSTRAINT "tenant_mappings_configuration_valid" CHECK (jsonb_typeof("tenant_mappings"."configuration") = 'object'
    AND octet_length("tenant_mappings"."configuration"::text) <= 8192),
	CONSTRAINT "tenant_mappings_credentials_valid" CHECK (length("tenant_mappings"."encrypted_credentials") BETWEEN 1 AND 8192
    AND length("tenant_mappings"."encryption_key_id") BETWEEN 1 AND 64)
);
--> statement-breakpoint
ALTER TABLE "tenant_mappings" ADD CONSTRAINT "tenant_mappings_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;