CREATE TABLE "credentials" (
	"id" uuid PRIMARY KEY NOT NULL,
	"tenant_id" uuid NOT NULL,
	"subject_id" uuid,
	"binding_key" text NOT NULL,
	"mechanism" text NOT NULL,
	"header_name" text,
	"allowed_origin" text NOT NULL,
	"encryption_key_id" text NOT NULL,
	"encrypted_secret" text NOT NULL,
	"expires_at" timestamp with time zone,
	"revoked_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "credentials_tenant_identity" UNIQUE("tenant_id","id"),
	CONSTRAINT "credentials_mechanism_valid" CHECK ((
    ("credentials"."mechanism" = 'bearer' AND "credentials"."header_name" IS NULL) OR
    ("credentials"."mechanism" = 'api_key' AND "credentials"."header_name" IS NOT NULL
      AND "credentials"."header_name" IN ('x-api-key', 'api-key'))
  )),
	CONSTRAINT "credentials_binding_valid" CHECK ("credentials"."binding_key" ~ '^[A-Za-z0-9_.-]{1,100}$')
);
--> statement-breakpoint
CREATE TABLE "instruction_policies" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"name" text NOT NULL,
	"instructions" text NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "instruction_policies_name_valid" CHECK (length(btrim("instruction_policies"."name")) BETWEEN 1 AND 120),
	CONSTRAINT "instruction_policies_text_valid" CHECK (length(btrim("instruction_policies"."instructions")) BETWEEN 1 AND 16384)
);
--> statement-breakpoint
ALTER TABLE "credentials" ADD CONSTRAINT "credentials_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "credentials" ADD CONSTRAINT "credentials_subject_tenant_fk" FOREIGN KEY ("tenant_id","subject_id") REFERENCES "public"."subjects"("tenant_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "instruction_policies" ADD CONSTRAINT "instruction_policies_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "credentials_tenant_binding" ON "credentials" USING btree ("tenant_id","binding_key") WHERE "credentials"."subject_id" IS NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "credentials_subject_binding" ON "credentials" USING btree ("tenant_id","subject_id","binding_key") WHERE "credentials"."subject_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "credentials_list" ON "credentials" USING btree ("tenant_id","id");--> statement-breakpoint
CREATE INDEX "instruction_policies_list" ON "instruction_policies" USING btree ("tenant_id","id");