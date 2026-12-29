CREATE TABLE "operator_api_keys" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"label" text NOT NULL,
	"key_digest" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone,
	"revoked_at" timestamp with time zone,
	CONSTRAINT "operator_api_keys_key_digest_unique" UNIQUE("key_digest"),
	CONSTRAINT "operator_api_keys_digest_valid" CHECK ("operator_api_keys"."key_digest" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "operator_api_keys_label_valid" CHECK (length(btrim("operator_api_keys"."label")) BETWEEN 1 AND 120)
);
--> statement-breakpoint
CREATE TABLE "tenant_provisionings" (
	"idempotency_key" text PRIMARY KEY NOT NULL,
	"tenant_id" uuid NOT NULL,
	"request_fingerprint" text NOT NULL,
	"fingerprint_key_id" text NOT NULL,
	"initial_key_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"completed_at" timestamp with time zone,
	CONSTRAINT "tenant_provisionings_tenant_id_unique" UNIQUE("tenant_id"),
	CONSTRAINT "tenant_provisionings_key_valid" CHECK ("tenant_provisionings"."idempotency_key" ~ '^[!-~]{1,128}$'),
	CONSTRAINT "tenant_provisionings_fingerprint_valid" CHECK ("tenant_provisionings"."request_fingerprint" ~ '^[0-9a-f]{64}$'
    AND length("tenant_provisionings"."fingerprint_key_id") BETWEEN 1 AND 64),
	CONSTRAINT "tenant_provisionings_completion_valid" CHECK (("tenant_provisionings"."completed_at" IS NULL) = ("tenant_provisionings"."initial_key_id" IS NULL))
);
--> statement-breakpoint
ALTER TABLE "tenants" DROP CONSTRAINT "tenants_status_valid";--> statement-breakpoint
-- A disabled tenant becomes a suspended one. It stays locked out, but work it had already admitted now settles.
UPDATE "tenants" SET "status" = 'suspended', "updated_at" = now() WHERE "status" = 'disabled';--> statement-breakpoint
ALTER TABLE "tenant_provisionings" ADD CONSTRAINT "tenant_provisionings_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tenant_provisionings" ADD CONSTRAINT "tenant_provisionings_initial_key_id_tenant_api_keys_id_fk" FOREIGN KEY ("initial_key_id") REFERENCES "public"."tenant_api_keys"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tenants" ADD CONSTRAINT "tenants_status_valid" CHECK ("tenants"."status" IN ('provisioning', 'active', 'suspended'));