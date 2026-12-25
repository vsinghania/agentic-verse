import { z } from 'zod';

import { agent_selector, legacy_selector_shape } from '../agent/agent.schemas.js';
import { execution_json } from '../lib/execution_json.schemas.js';
import { subject_external_ref } from '../subject/subject.schemas.js';
import type { RunCreate, RunError, RunTaskInput } from './run.types.js';

const standalone_run = z.strictObject({
  agent: agent_selector,
  subject_external_ref: subject_external_ref.optional(),
  input: execution_json,
});

const session_run = z.strictObject({ session_id: z.uuid(), input: execution_json });
export const run_create = z.union([standalone_run, session_run]) satisfies z.ZodType<RunCreate>;

const existing_run = z.strictObject({ kind: z.literal('existing_run'), run_id: z.uuid() });
const external_run = standalone_run.extend({ kind: z.literal('agent') });

const external_session = session_run.extend({ kind: z.literal('session') });
export const run_task_input = z.discriminatedUnion('kind', [existing_run, external_run, external_session]) satisfies z.ZodType<RunTaskInput>;

// The registry schema describes the structural contract. Runtime bounds remain at the worker boundary.
export const run_task_contract = z.discriminatedUnion('kind', [
  existing_run,
  external_run.extend({ agent: legacy_selector_shape }),
]);

export const session_task_contract = z.discriminatedUnion('kind', [
  ...run_task_contract.options,
  external_session,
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
    'execution_exhausted', 'execution_skipped', 'task_timeout', 'missing_local_result',
  ]),
  message: z.string().max(160),
}) satisfies z.ZodType<RunError>;
