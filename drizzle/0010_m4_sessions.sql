CREATE TABLE "sessions" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"subject_id" uuid,
	"pinned_graph" jsonb NOT NULL,
	"entry_node_id" text NOT NULL,
	"last_active_node_id" text,
	"continuation_policy" text DEFAULT 'entry_agent' NOT NULL,
	"status" text DEFAULT 'OPEN' NOT NULL,
	"active_run_id" uuid,
	"paused_by_run_id" uuid,
	"next_run_sequence" bigint DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "sessions_tenant_identity" UNIQUE("tenant_id","id"),
	CONSTRAINT "sessions_sequence_positive" CHECK ("sessions"."next_run_sequence" > 0),
	CONSTRAINT "sessions_policy_valid" CHECK ("sessions"."continuation_policy" IN ('entry_agent','last_active')),
	CONSTRAINT "sessions_status_valid" CHECK (
    ("sessions"."status" = 'OPEN' AND "sessions"."paused_by_run_id" IS NULL)
    OR ("sessions"."status" = 'PAUSED' AND "sessions"."active_run_id" IS NULL AND "sessions"."paused_by_run_id" IS NOT NULL)
  )
);
--> statement-breakpoint
ALTER TABLE "runs" ALTER COLUMN "pinned_graph" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "runs" ALTER COLUMN "entry_node_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "session_id" uuid;--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "session_sequence" bigint;--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "runtime_context" jsonb;--> statement-breakpoint
ALTER TABLE "runs" ADD CONSTRAINT "runs_session_identity" UNIQUE("tenant_id","session_id","id");--> statement-breakpoint
ALTER TABLE "sessions" ADD CONSTRAINT "sessions_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sessions" ADD CONSTRAINT "sessions_owned_subject" FOREIGN KEY ("tenant_id","subject_id") REFERENCES "public"."subjects"("tenant_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sessions" ADD CONSTRAINT "sessions_owned_active_run" FOREIGN KEY ("tenant_id","id","active_run_id") REFERENCES "public"."runs"("tenant_id","session_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sessions" ADD CONSTRAINT "sessions_owned_paused_run" FOREIGN KEY ("tenant_id","id","paused_by_run_id") REFERENCES "public"."runs"("tenant_id","session_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "runs" ADD CONSTRAINT "runs_owned_session" FOREIGN KEY ("tenant_id","session_id") REFERENCES "public"."sessions"("tenant_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "runs_session_queue" ON "runs" USING btree ("tenant_id","session_id","session_sequence") WHERE "runs"."session_id" IS NOT NULL AND "runs"."status" = 'QUEUED' AND "runs"."entry_node_id" IS NULL;--> statement-breakpoint
ALTER TABLE "runs" ADD CONSTRAINT "runs_session_sequence" UNIQUE("tenant_id","session_id","session_sequence");--> statement-breakpoint
ALTER TABLE "runs" ADD CONSTRAINT "runs_graph_owner" CHECK (
    ("runs"."session_id" IS NULL AND "runs"."session_sequence" IS NULL
      AND "runs"."pinned_graph" IS NOT NULL AND "runs"."entry_node_id" IS NOT NULL)
    OR ("runs"."session_id" IS NOT NULL AND "runs"."session_sequence" IS NOT NULL AND "runs"."session_sequence" > 0
      AND "runs"."pinned_graph" IS NULL AND ("runs"."entry_node_id" IS NOT NULL OR "runs"."status" IN ('QUEUED','FAILED')))
  );--> statement-breakpoint
ALTER TABLE "runs" ADD CONSTRAINT "runs_context_shape" CHECK (
    ("runs"."session_id" IS NOT NULL AND "runs"."status" = 'SUCCEEDED') = ("runs"."runtime_context" IS NOT NULL)
    AND ("runs"."runtime_context" IS NULL OR jsonb_typeof("runs"."runtime_context") = 'object')
  );