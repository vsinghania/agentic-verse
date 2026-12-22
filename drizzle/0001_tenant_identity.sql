CREATE TABLE "subjects" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"external_ref" text NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "subjects_tenant_external_ref" UNIQUE("tenant_id","external_ref"),
	CONSTRAINT "subjects_tenant_identity" UNIQUE("tenant_id","id"),
	CONSTRAINT "subjects_external_ref_valid" CHECK (length(btrim("subjects"."external_ref")) BETWEEN 1 AND 256),
	CONSTRAINT "subjects_status_valid" CHECK ("subjects"."status" IN ('active', 'disabled'))
);
--> statement-breakpoint
CREATE TABLE "tenant_api_keys" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"label" text NOT NULL,
	"key_digest" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone,
	"revoked_at" timestamp with time zone,
	CONSTRAINT "tenant_api_keys_key_digest_unique" UNIQUE("key_digest"),
	CONSTRAINT "tenant_api_keys_digest_valid" CHECK ("tenant_api_keys"."key_digest" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "tenant_api_keys_label_valid" CHECK (length(btrim("tenant_api_keys"."label")) BETWEEN 1 AND 120)
);
--> statement-breakpoint
ALTER TABLE "tenants" ADD COLUMN "kind" text DEFAULT 'customer' NOT NULL;--> statement-breakpoint
ALTER TABLE "subjects" ADD CONSTRAINT "subjects_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tenant_api_keys" ADD CONSTRAINT "tenant_api_keys_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "tenant_api_keys_tenant_id" ON "tenant_api_keys" USING btree ("tenant_id","id");--> statement-breakpoint
CREATE UNIQUE INDEX "tenants_one_platform" ON "tenants" USING btree ("kind") WHERE "tenants"."kind" = 'platform';--> statement-breakpoint
ALTER TABLE "tenants" ADD CONSTRAINT "tenants_kind_valid" CHECK ("tenants"."kind" IN ('customer', 'platform'));