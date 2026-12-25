import { z } from 'zod';

import { JsonData } from '../lib/json_data.js';
import type { JsonValue } from '../lib/json.types.js';
import { execution_json } from '../lib/execution_json.schemas.js';
import type { RuntimeObservation, RuntimeResult } from './runtime.types.js';

export const MAX_CONTEXT_BYTES = 128 * 1024;
export const runtime_context = z.custom<JsonValue>((value) =>
  value !== null && typeof value === 'object' && !Array.isArray(value) && JsonData.isBounded(value, MAX_CONTEXT_BYTES),
);

const counters = z.strictObject({
  input_tokens: z.int().nonnegative().optional(),
  output_tokens: z.int().nonnegative().optional(),
  total_tokens: z.int().nonnegative().optional(),
});

export const runtime_result = z.strictObject({
  output: execution_json,
  runtime_context: runtime_context.optional(),
  streamed: z.boolean().optional(),
  final_node_id: z.string().min(1).max(768),
  usage: counters.optional(),
}) satisfies z.ZodType<RuntimeResult>;

export const runtime_observation = z.strictObject({
  event_type: z.string().regex(/^[a-z][a-z0-9_.-]{0,79}$/),
  counters,
}) satisfies z.ZodType<RuntimeObservation>;
