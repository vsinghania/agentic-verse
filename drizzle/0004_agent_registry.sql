CREATE TABLE "agent_versions" (
	"id" uuid PRIMARY KEY NOT NULL,
	"tenant_id" uuid NOT NULL,
	"agent_id" uuid NOT NULL,
	"version" integer NOT NULL,
	"config" jsonb NOT NULL,
	"source_agent_version_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "agent_versions_tenant_identity" UNIQUE("tenant_id","agent_id","id"),
	CONSTRAINT "agent_versions_ordinal" UNIQUE("tenant_id","agent_id","version"),
	CONSTRAINT "agent_versions_source_identity" UNIQUE("tenant_id","agent_id","source_agent_version_id"),
	CONSTRAINT "agent_versions_ordinal_valid" CHECK ("agent_versions"."version" > 0),
	CONSTRAINT "agent_versions_config_object" CHECK (jsonb_typeof("agent_versions"."config") = 'object')
);
--> statement-breakpoint
CREATE TABLE "agents" (
	"id" uuid PRIMARY KEY NOT NULL,
	"tenant_id" uuid NOT NULL,
	"name" text NOT NULL,
	"description" text,
	"status" text DEFAULT 'active' NOT NULL,
	"default_version_id" uuid NOT NULL,
	"source_agent_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "agents_tenant_identity" UNIQUE("tenant_id","id"),
	CONSTRAINT "agents_source_identity" UNIQUE("tenant_id","source_agent_id"),
	CONSTRAINT "agents_name_valid" CHECK (length(btrim("agents"."name")) BETWEEN 1 AND 120),
	CONSTRAINT "agents_status_valid" CHECK ("agents"."status" IN ('active', 'disabled'))
);
--> statement-breakpoint
ALTER TABLE "agent_versions" ADD CONSTRAINT "agent_versions_agent_tenant_fk" FOREIGN KEY ("tenant_id","agent_id") REFERENCES "public"."agents"("tenant_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_versions" ADD CONSTRAINT "agent_versions_source_fk" FOREIGN KEY ("source_agent_version_id") REFERENCES "public"."agent_versions"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agents" ADD CONSTRAINT "agents_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agents" ADD CONSTRAINT "agents_source_fk" FOREIGN KEY ("source_agent_id") REFERENCES "public"."agents"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agents" ADD CONSTRAINT "agents_default_version_fk" FOREIGN KEY ("tenant_id","id","default_version_id") REFERENCES "public"."agent_versions"("tenant_id","agent_id","id") ON DELETE no action ON UPDATE no action DEFERRABLE INITIALLY DEFERRED;--> statement-breakpoint
CREATE INDEX "agents_list" ON "agents" USING btree ("tenant_id","id");
--> statement-breakpoint
CREATE FUNCTION agenticverse_guard_agent_identity() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF ROW(NEW.id, NEW.tenant_id, NEW.source_agent_id) IS DISTINCT FROM
       ROW(OLD.id, OLD.tenant_id, OLD.source_agent_id) THEN
      RAISE check_violation USING CONSTRAINT = 'agents_identity_immutable';
    END IF;
  ELSIF NEW.source_agent_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM public.agents AS source
    JOIN public.tenants AS owner ON owner.id = source.tenant_id
    JOIN public.tenants AS consumer ON consumer.id = NEW.tenant_id
    WHERE source.id = NEW.source_agent_id AND owner.kind = 'platform' AND consumer.kind = 'customer'
  ) THEN
    RAISE check_violation USING CONSTRAINT = 'agents_platform_source';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER agents_identity_guard BEFORE INSERT OR UPDATE ON agents
FOR EACH ROW EXECUTE FUNCTION agenticverse_guard_agent_identity();
--> statement-breakpoint
CREATE FUNCTION agenticverse_guard_agent_version() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP <> 'INSERT' THEN
    RAISE check_violation USING CONSTRAINT = 'agent_versions_immutable';
  END IF;
  IF NEW.source_agent_version_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM public.agent_versions AS source
    JOIN public.agents AS local ON local.source_agent_id = source.agent_id
    WHERE source.id = NEW.source_agent_version_id
      AND local.tenant_id = NEW.tenant_id AND local.id = NEW.agent_id
  ) THEN
    RAISE check_violation USING CONSTRAINT = 'agent_versions_platform_source';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER agent_versions_identity_guard BEFORE INSERT OR UPDATE OR DELETE ON agent_versions
FOR EACH ROW EXECUTE FUNCTION agenticverse_guard_agent_version();
