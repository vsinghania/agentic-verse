import { z } from 'zod';

import { agent_selector, agent_selector_shape } from '../agent/agent.schemas.js';
import { JsonData } from '../lib/json_data.js';
import type { JsonValue } from '../lib/json.types.js';
import { subject_external_ref } from '../subject/subject.schemas.js';
import { MAX_RUN_JSON_BYTES } from './run.types.js';
import type { RunCreate, RunError, RunTaskInput } from './run.types.js';

export const run_json = z.custom<JsonValue>((value) => JsonData.isBounded(value, MAX_RUN_JSON_BYTES));
export const run_create = z.strictObject({
  agent: agent_selector,
  subject_external_ref: subject_external_ref.optional(),
  input: run_json,
}) satisfies z.ZodType<RunCreate>;

const existing_run = z.strictObject({ kind: z.literal('existing_run'), run_id: z.uuid() });
const external_run = run_create.extend({ kind: z.literal('agent') });

export const run_task_input = z.discriminatedUnion('kind', [existing_run, external_run]) satisfies z.ZodType<RunTaskInput>;

// The registry schema describes the structural contract. Runtime bounds remain at the worker boundary.
export const run_task_contract = z.discriminatedUnion('kind', [
  existing_run,
  external_run.extend({ agent: agent_selector_shape }),
]);

export const run_error = z.strictObject({
  code: z.enum([
    'runtime_unavailable', 'runtime_failed', 'invalid_runtime_result', 'dispatch_rejected',
    'execution_exhausted', 'execution_skipped',
  ]),
  message: z.string().max(160),
}) satisfies z.ZodType<RunError>;
