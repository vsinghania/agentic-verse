import type { AgentInputItem, FunctionCallResultItem } from '@openai/agents';
import { z } from 'zod';

import { JsonData } from '../../lib/json_data.js';
import type { JsonValue } from '../../lib/json.types.js';
import { PermanentRuntimeError } from '../runtime_error.js';
import { MAX_CONTEXT_BYTES } from '../runtime.schemas.js';
import type { CommittedTurn } from '../runtime.types.js';

const user = z.strictObject({ role: z.literal('user'), content: z.string() });
const assistant = z.strictObject({
  role: z.literal('assistant'),
  phase: z.enum(['commentary', 'final_answer']).optional(),
  status: z.literal('completed'),
  content: z.array(z.strictObject({ type: z.literal('output_text'), text: z.string() })).min(1),
});
const call = z.strictObject({
  type: z.literal('function_call'),
  callId: z.string().min(1),
  name: z.string().min(1),
  arguments: z.string(),
  status: z.literal('completed').optional(),
});
const result = z.strictObject({
  type: z.literal('function_call_result'),
  callId: z.string().min(1),
  name: z.string().min(1),
  status: z.literal('completed'),
  output: z.union([
    z.string(),
    z.strictObject({ type: z.literal('text'), text: z.string() }),
    z.array(z.strictObject({ type: z.literal('input_text'), text: z.string() })).min(1),
  ]),
});
const reasoning = z.strictObject({
  type: z.literal('reasoning'),
  content: z.tuple([]),
  providerData: z.strictObject({
    encrypted_content: z.string().min(1).max(MAX_CONTEXT_BYTES).regex(/^[A-Za-z0-9+/_=-]+$/),
  }),
});
const turn = z.strictObject({
  format: z.literal('openai_agents.v1'),
  user,
  items: z.array(z.union([assistant, call, result, reasoning])).min(1),
});

export class OpenAiSessionHistory {
  static serializeInput(input: JsonValue): string {
    return typeof input === 'string' ? input : JsonData.canonical(input);
  }

  static restoreConversationHistory(turns: CommittedTurn[]): AgentInputItem[] {
    const history: AgentInputItem[] = [];
    for (const prior of turns) {
      const parsed = this.validate(prior.context, prior.output);
      if (parsed.user.content !== this.serializeInput(prior.input)) {
        throw new PermanentRuntimeError('invalid_runtime_result');
      }
      history.push(parsed.user, ...parsed.items);
    }
    return history;
  }

  static captureTurnContext(text: string, items: AgentInputItem[], output: JsonValue): JsonValue {
    // Only retain supported root-visible data. Responses IDs and provider metadata are request-local.
    const context = {
      format: 'openai_agents.v1',
      user: { role: 'user', content: text },
      items: items.map((item) => this.project(item)),
    };
    if (Buffer.byteLength(JSON.stringify(context)) > MAX_CONTEXT_BYTES) {
      throw new PermanentRuntimeError('runtime_limit_exceeded');
    }
    if (!JsonData.isBounded(context, MAX_CONTEXT_BYTES)) {
      throw new PermanentRuntimeError('invalid_runtime_result');
    }
    this.validate(context, output);
    return context;
  }

  private static project(item: AgentInputItem) {
    if ('role' in item && item.role === 'assistant') {
      return {
        role: item.role,
        ...(item.phase ? { phase: item.phase } : {}),
        status: item.status,
        content: item.content.map((part) => part.type === 'output_text' ? { type: part.type, text: part.text } : null),
      };
    }
    if (item.type === 'reasoning') {
      // The Responses converter needs only this opaque value for stateless continuation.
      const encrypted_content: unknown = item.providerData?.encrypted_content;
      if (typeof encrypted_content !== 'string') {
        throw new PermanentRuntimeError('invalid_runtime_result');
      }
      return { type: item.type, content: [], providerData: { encrypted_content } };
    }
    if (item.type === 'function_call') {
      if (item.namespace || item.caller?.type === 'program') {
        throw new PermanentRuntimeError('invalid_runtime_result');
      }
      return {
        type: item.type,
        callId: item.callId,
        name: item.name,
        arguments: item.arguments,
        ...(item.status ? { status: item.status } : {}),
      };
    }
    if (item.type === 'function_call_result') {
      if (item.namespace || item.caller?.type === 'program') {
        throw new PermanentRuntimeError('invalid_runtime_result');
      }
      return {
        type: item.type,
        callId: item.callId,
        name: item.name,
        status: item.status,
        output: this.projectToolOutput(item.output),
      };
    }
    throw new PermanentRuntimeError('invalid_runtime_result');
  }

  private static projectToolOutput(output: FunctionCallResultItem['output']) {
    if (typeof output === 'string') {
      return output;
    }
    if (Array.isArray(output)) {
      return output.map((part) => part.type === 'input_text' ? { type: part.type, text: part.text } : null);
    }
    if (output.type !== 'text') {
      throw new PermanentRuntimeError('invalid_runtime_result');
    }
    return { type: output.type, text: output.text };
  }

  private static validate(context: JsonValue, output: JsonValue) {
    const parsed = turn.safeParse(context);
    if (!parsed.success) {
      throw new PermanentRuntimeError('invalid_runtime_result', { cause: parsed.error });
    }
    const pending = new Map<string, string>();
    const seen = new Set<string>();
    for (const item of parsed.data.items) {
      if ('role' in item || item.type === 'reasoning') {
        continue;
      }
      if (item.type === 'function_call') {
        if (seen.has(item.callId)) {
          throw new PermanentRuntimeError('invalid_runtime_result');
        }
        seen.add(item.callId);
        pending.set(item.callId, item.name);
      } else if (pending.get(item.callId) !== item.name) {
        throw new PermanentRuntimeError('invalid_runtime_result');
      } else {
        pending.delete(item.callId);
      }
    }
    const last = parsed.data.items.at(-1);
    if (pending.size || !last || !('role' in last) || !this.matchesOutput(last.content.map((part) => part.text).join(''), output)) {
      throw new PermanentRuntimeError('invalid_runtime_result');
    }
    return parsed.data;
  }

  private static matchesOutput(text: string, output: JsonValue) {
    if (typeof output === 'string') {
      return output === text;
    }
    try {
      const value: unknown = JSON.parse(text);
      return JsonData.isBounded(value, 32 * 1024) && JsonData.canonical(value) === JsonData.canonical(output);
    } catch {
      return false;
    }
  }
}
