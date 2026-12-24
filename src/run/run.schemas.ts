import { z } from 'zod';

import { agent_selector, legacy_selector_shape } from '../agent/agent.schemas.js';
import { execution_json } from '../lib/execution_json.schemas.js';
import { subject_external_ref } from '../subject/subject.schemas.js';
import type { RunCreate, RunError, RunTaskInput } from './run.types.js';

export const run_create = z.strictObject({
  agent: agent_selector,
  subject_external_ref: subject_external_ref.optional(),
  input: execution_json,
}) satisfies z.ZodType<RunCreate>;

const existing_run = z.strictObject({ kind: z.literal('existing_run'), run_id: z.uuid() });
const external_run = run_create.extend({ kind: z.literal('agent') });

export const run_task_input = z.discriminatedUnion('kind', [existing_run, external_run]) satisfies z.ZodType<RunTaskInput>;

// The registry schema describes the structural contract. Runtime bounds remain at the worker boundary.
export const run_task_contract = z.discriminatedUnion('kind', [
  existing_run,
  external_run.extend({ agent: legacy_selector_shape }),
]);

export const submission_policy = z.strictObject({
  max_attempts: z.int().min(1).max(10),
  max_suspensions: z.literal(0),
  attempt_timeout_ms: z.int().min(100).max(3_600_000),
  task_timeout_ms: z.int().min(100).max(3_600_000).optional(),
  retry_base_ms: z.int().positive().max(3_600_000),
  retry_cap_ms: z.int().positive().max(3_600_000),
}).refine((policy) => policy.retry_base_ms <= policy.retry_cap_ms);

export const run_error = z.strictObject({
  code: z.enum([
    'runtime_unavailable', 'runtime_limit_exceeded', 'unsupported_graph', 'runtime_failed', 'invalid_runtime_result', 'dispatch_rejected',
    'execution_exhausted', 'execution_skipped', 'task_timeout',
  ]),
  message: z.string().max(160),
}) satisfies z.ZodType<RunError>;
