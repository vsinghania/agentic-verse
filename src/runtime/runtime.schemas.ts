import { z } from 'zod';

import { execution_json } from '../lib/execution_json.schemas.js';
import type { RuntimeObservation, RuntimeResult } from './runtime.types.js';

const counters = z.strictObject({
  input_tokens: z.int().nonnegative().optional(),
  output_tokens: z.int().nonnegative().optional(),
  total_tokens: z.int().nonnegative().optional(),
});

export const runtime_result = z.strictObject({
  output: execution_json,
  streamed: z.boolean().optional(),
  final_node_id: z.string().min(1).max(768),
  usage: counters.optional(),
}) satisfies z.ZodType<RuntimeResult>;

export const runtime_observation = z.strictObject({
  event_type: z.string().regex(/^[a-z][a-z0-9_.-]{0,79}$/),
  counters,
}) satisfies z.ZodType<RuntimeObservation>;
