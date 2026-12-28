import type { StreamEvent } from '@openai/agents';
import { z } from 'zod';

import type { JsonValue } from '../../lib/json.types.js';

const reference = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
const index = z.int().nonnegative();
const native_event = z.object({
  type: z.string().regex(/^(?:response\.[a-z_.]{1,64}|error)$/),
  sequence_number: index.optional(),
  item_id: reference.optional(),
  output_index: index.optional(),
  content_index: index.optional(),
  response: z.object({
    id: reference.optional(),
    status: reference.optional(),
    error: z.object({ code: reference.optional() }).nullish(),
  }).optional(),
  item: z.object({
    id: reference.optional(),
    type: reference.optional(),
    call_id: reference.optional(),
    name: reference.optional(),
    status: reference.optional(),
  }).optional(),
  code: reference.nullish(),
});
const usage = z.object({
  input_tokens: index.optional(),
  output_tokens: index.optional(),
  total_tokens: index.optional(),
});

export class OpenAiModelDiagnostics {
  // Only select correlation and lifecycle fields. Provider metadata can include headers and private payloads.
  static project(event: StreamEvent): Record<string, JsonValue> {
    if (event.type === 'response_done') {
      return this.completed(event.response);
    }
    if (event.type === 'output_text_delta') {
      return this.references({ item_id: event.itemId });
    }
    if (event.type !== 'model') {
      return {};
    }

    const parsed = native_event.safeParse(event.event);
    if (!parsed.success) {
      return { truncated: true };
    }
    const native = parsed.data;
    const result = this.references({
      response_id: native.response?.id,
      response_status: native.response?.status,
      item_id: native.item_id ?? native.item?.id,
      item_type: native.item?.type,
      item_status: native.item?.status,
      call_id: native.item?.call_id ?? event.toolInput?.callId,
      name: native.item?.name ?? (event.toolInput?.type === 'start' ? event.toolInput.name : undefined),
      error_code: native.response?.error?.code ?? native.code,
    });
    result.native_type = native.type;
    for (const key of ['sequence_number', 'output_index', 'content_index'] as const) {
      const value = native[key];
      if (value !== undefined) {
        result[key] = value;
      }
    }
    if (event.toolInput?.type === 'delta') {
      result.argument_delta_bytes = Buffer.byteLength(event.toolInput.delta);
    }
    return result;
  }

  private static completed(response: Extract<StreamEvent, { type: 'response_done' }>['response']) {
    const result = this.references({ response_id: response.id, request_id: response.requestId });
    const counters = usage.safeParse(response.rawUsage);
    if (counters.success) {
      const observed: Record<string, number> = {};
      for (const key of ['input_tokens', 'output_tokens', 'total_tokens'] as const) {
        const value = counters.data[key];
        if (value !== undefined) {
          observed[key] = value;
        }
      }
      result.usage = observed;
    }
    const items: JsonValue[] = [];
    for (const item of response.output.slice(0, 8)) {
      const fields = this.references({
        type: item.type,
        id: 'id' in item ? item.id : undefined,
        status: 'status' in item ? item.status : undefined,
      });
      if (item.type === 'function_call') {
        Object.assign(fields, this.references({ call_id: item.callId, name: item.name }));
        fields.argument_bytes = Buffer.byteLength(item.arguments);
      }
      items.push(fields);
    }
    result.items = items;
    if (items.length !== response.output.length) {
      result.truncated = true;
    }
    return result;
  }

  private static references(values: Record<string, unknown>): Record<string, JsonValue> {
    const fields: Record<string, JsonValue> = {};
    for (const [key, value] of Object.entries(values)) {
      if (value === undefined) {
        continue;
      }
      const parsed = reference.safeParse(value);
      if (parsed.success) {
        fields[key] = parsed.data;
      } else {
        fields.truncated = true;
      }
    }
    return fields;
  }
}
