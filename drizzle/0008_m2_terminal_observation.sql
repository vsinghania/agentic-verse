DROP INDEX "runs_bound_scan";--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "el_capitan_terminal_status" text;--> statement-breakpoint
CREATE INDEX "runs_unconfirmed_bound_scan" ON "runs" USING btree ("id") WHERE
    "runs"."el_capitan_task_id" IS NOT NULL AND "runs"."el_capitan_terminal_status" IS NULL
  ;--> statement-breakpoint
ALTER TABLE "runs" ADD CONSTRAINT "runs_engine_terminal_status_valid" CHECK (
    "runs"."el_capitan_terminal_status" IS NULL OR
    ("runs"."el_capitan_task_id" IS NOT NULL AND "runs"."el_capitan_terminal_status" IN ('succeeded','failed','skipped'))
  );
