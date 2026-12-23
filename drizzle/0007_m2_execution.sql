CREATE TABLE "dispatch_outbox" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"run_id" uuid NOT NULL,
	"status" text DEFAULT 'PENDING' NOT NULL,
	"attempt_count" integer DEFAULT 0 NOT NULL,
	"next_attempt_at" timestamp with time zone DEFAULT now() NOT NULL,
	"reservation_id" uuid,
	"reserved_until" timestamp with time zone,
	"last_error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "dispatch_one_per_run" UNIQUE("tenant_id","run_id"),
	CONSTRAINT "dispatch_status_valid" CHECK ("dispatch_outbox"."status" IN ('PENDING','DISPATCHED')),
	CONSTRAINT "dispatch_reservation_shape" CHECK (
    ("dispatch_outbox"."reservation_id" IS NULL) = ("dispatch_outbox"."reserved_until" IS NULL)
    AND ("dispatch_outbox"."status" = 'PENDING' OR "dispatch_outbox"."reservation_id" IS NULL)
    AND "dispatch_outbox"."attempt_count" >= 0
  )
);
--> statement-breakpoint
CREATE TABLE "raw_run_events" (
	"tenant_id" uuid NOT NULL,
	"attempt_id" uuid NOT NULL,
	"sequence" bigint NOT NULL,
	"runtime" text NOT NULL,
	"event_type" text NOT NULL,
	"payload" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "raw_run_events_sequence" PRIMARY KEY("tenant_id","attempt_id","sequence"),
	CONSTRAINT "raw_run_events_bounds" CHECK ("raw_run_events"."sequence" > 0 AND octet_length("raw_run_events"."payload"::text) <= 8192
    AND length("raw_run_events"."event_type") BETWEEN 1 AND 80 AND "raw_run_events"."runtime" IN ('openai_agents','codex'))
);
--> statement-breakpoint
CREATE TABLE "run_attempts" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"run_id" uuid NOT NULL,
	"attempt_number" integer NOT NULL,
	"el_capitan_attempt_id" text NOT NULL,
	"fencing_token" bigint NOT NULL,
	"worker_id" text NOT NULL,
	"status" text DEFAULT 'RUNNING' NOT NULL,
	"usage" jsonb,
	"error" jsonb,
	"next_raw_event_sequence" bigint DEFAULT 1 NOT NULL,
	"started_at" timestamp with time zone DEFAULT now() NOT NULL,
	"completed_at" timestamp with time zone,
	CONSTRAINT "attempts_run_identity" UNIQUE("tenant_id","run_id","id"),
	CONSTRAINT "attempts_tenant_identity" UNIQUE("tenant_id","id"),
	CONSTRAINT "attempts_run_ordinal" UNIQUE("tenant_id","run_id","attempt_number"),
	CONSTRAINT "attempts_tenant_engine_attempt" UNIQUE("tenant_id","el_capitan_attempt_id"),
	CONSTRAINT "attempts_identity_positive" CHECK ("run_attempts"."attempt_number" > 0 AND "run_attempts"."fencing_token" > 0
    AND "run_attempts"."next_raw_event_sequence" > 0),
	CONSTRAINT "attempts_status_valid" CHECK ("run_attempts"."status" IN ('RUNNING','SUCCEEDED','FAILED','ABANDONED')),
	CONSTRAINT "attempts_terminal_shape" CHECK (("run_attempts"."status" = 'RUNNING') = ("run_attempts"."completed_at" IS NULL)
    AND ("run_attempts"."status" = 'FAILED') = ("run_attempts"."error" IS NOT NULL))
);
--> statement-breakpoint
CREATE TABLE "run_events" (
	"tenant_id" uuid NOT NULL,
	"run_id" uuid NOT NULL,
	"attempt_id" uuid,
	"sequence" bigint NOT NULL,
	"event_type" text NOT NULL,
	"payload" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "run_events_sequence" PRIMARY KEY("tenant_id","run_id","sequence"),
	CONSTRAINT "run_events_bounds" CHECK ("run_events"."sequence" > 0 AND octet_length("run_events"."payload"::text) <= 8192)
);
--> statement-breakpoint
CREATE TABLE "runs" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"subject_id" uuid,
	"source" text NOT NULL,
	"status" text DEFAULT 'QUEUED' NOT NULL,
	"pinned_graph" jsonb NOT NULL,
	"entry_node_id" text NOT NULL,
	"final_node_id" text,
	"input" jsonb NOT NULL,
	"output" jsonb,
	"active_attempt_id" uuid,
	"el_capitan_task_id" text,
	"el_capitan_workflow_run_id" text,
	"idempotency_key" text,
	"request_hash" text,
	"next_event_sequence" bigint DEFAULT 1 NOT NULL,
	"error" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"started_at" timestamp with time zone,
	"completed_at" timestamp with time zone,
	CONSTRAINT "runs_tenant_identity" UNIQUE("tenant_id","id"),
	CONSTRAINT "runs_tenant_key" UNIQUE("tenant_id","idempotency_key"),
	CONSTRAINT "runs_tenant_task" UNIQUE("tenant_id","el_capitan_task_id"),
	CONSTRAINT "runs_source_valid" CHECK (
    ("runs"."source" = 'api' AND "runs"."idempotency_key" IS NOT NULL AND "runs"."request_hash" IS NOT NULL
      AND "runs"."el_capitan_workflow_run_id" IS NULL)
    OR ("runs"."source" = 'el_capitan' AND "runs"."idempotency_key" IS NULL AND "runs"."request_hash" IS NULL
      AND "runs"."el_capitan_task_id" IS NOT NULL)
  ),
	CONSTRAINT "runs_status_valid" CHECK ("runs"."status" IN ('QUEUED','RUNNING','RETRYING','SUCCEEDED','FAILED')),
	CONSTRAINT "runs_terminal_shape" CHECK (
    ("runs"."status" IN ('SUCCEEDED','FAILED')) = ("runs"."completed_at" IS NOT NULL)
    AND ("runs"."status" = 'SUCCEEDED') = ("runs"."final_node_id" IS NOT NULL AND "runs"."output" IS NOT NULL)
    AND ("runs"."status" = 'FAILED') = ("runs"."error" IS NOT NULL)
  ),
	CONSTRAINT "runs_event_sequence_positive" CHECK ("runs"."next_event_sequence" > 0)
);
--> statement-breakpoint
ALTER TABLE "dispatch_outbox" ADD CONSTRAINT "dispatch_owned_run" FOREIGN KEY ("tenant_id","run_id") REFERENCES "public"."runs"("tenant_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "raw_run_events" ADD CONSTRAINT "raw_run_events_owned_attempt" FOREIGN KEY ("tenant_id","attempt_id") REFERENCES "public"."run_attempts"("tenant_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "run_attempts" ADD CONSTRAINT "attempts_owned_run" FOREIGN KEY ("tenant_id","run_id") REFERENCES "public"."runs"("tenant_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "run_events" ADD CONSTRAINT "run_events_owned_run" FOREIGN KEY ("tenant_id","run_id") REFERENCES "public"."runs"("tenant_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "run_events" ADD CONSTRAINT "run_events_owned_attempt" FOREIGN KEY ("tenant_id","run_id","attempt_id") REFERENCES "public"."run_attempts"("tenant_id","run_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "runs" ADD CONSTRAINT "runs_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "runs" ADD CONSTRAINT "runs_owned_subject" FOREIGN KEY ("tenant_id","subject_id") REFERENCES "public"."subjects"("tenant_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "runs" ADD CONSTRAINT "runs_owned_active_attempt" FOREIGN KEY ("tenant_id","id","active_attempt_id") REFERENCES "public"."run_attempts"("tenant_id","run_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "dispatch_due" ON "dispatch_outbox" USING btree ("tenant_id","next_attempt_at","id") WHERE "dispatch_outbox"."status" = 'PENDING';--> statement-breakpoint
CREATE INDEX "runs_bound_scan" ON "runs" USING btree ("id") WHERE "runs"."el_capitan_task_id" IS NOT NULL;