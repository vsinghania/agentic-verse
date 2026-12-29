import assert from 'node:assert/strict';

import { OpenAIProvider } from '@openai/agents';
import OpenAI from 'openai';

export type Step = {
  text?: string;
  chunk_size?: number;
  reasoning?: string;
  calls?: { name: string; arguments: string; call_id: string }[];
  missing_usage?: boolean;
  interrupted?: boolean;
  usage?: { input_tokens: number; output_tokens: number; total_tokens: number };
  before?: (signal: AbortSignal) => Promise<void>;
};

export class OpenAiFixture {
  readonly requests: Record<string, unknown>[] = [];
  readonly provider = new OpenAIProvider({
    openAIClient: new OpenAI({ apiKey: 'fixture', maxRetries: 0, fetch: this.fetch.bind(this) }),
  });

  /** Takes the steps in order, or a function that chooses one for each request. */
  constructor(private readonly steps: Step[] | ((body: Record<string, unknown>) => Step)) {}

  private async fetch(_url: string | URL | Request, init?: RequestInit): Promise<Response> {
    assert.equal(typeof init?.body, 'string');
    const body = JSON.parse(String(init?.body));
    this.requests.push(body);
    const step = typeof this.steps === 'function' ? this.steps(body) : this.steps.shift();
    assert.ok(step, 'Unexpected model call');
    assert.ok(init?.signal);
    await step.before?.(init.signal);
    const id = 'resp_' + this.requests.length;
    const output = step.calls?.map((call, index) => ({
      type: 'function_call',
      status: 'completed',
      id: id + '_' + index,
      ...call,
    })) ?? [{
      type: 'message',
      id: id + '_message',
      role: 'assistant',
      status: 'completed',
      content: [{ type: 'output_text', text: step.text, annotations: [] }],
    }];
    const reasoning = step.reasoning ? [{
      type: 'reasoning',
      id: id + '_reasoning',
      summary: [{ type: 'summary_text', text: 'private-reasoning-summary' }],
      content: [{ type: 'reasoning_text', text: 'private-reasoning-content' }],
      encrypted_content: step.reasoning,
      metadata: { internal: 'private-reasoning-metadata' },
    }] : [];
    const response = {
      id,
      status: 'completed',
      metadata: { authorization: 'private-fixture-metadata' },
      output: [...reasoning, ...output],
      usage: step.missing_usage ? null : step.usage ?? { input_tokens: 5, output_tokens: 2, total_tokens: 7 },
    };
    if (!body.stream) {
      return Response.json(response);
    }
    const events: object[] = [{ type: 'response.created', response: { id, output: [] }, sequence_number: 0 }];
    const text = step.text ?? '';
    const chunk_size = step.chunk_size ?? text.length;
    for (let offset = 0; offset < text.length; offset += chunk_size) {
      events.push({
        type: 'response.output_text.delta',
        item_id: id + '_message',
        output_index: reasoning.length,
        content_index: 0,
        sequence_number: events.length,
        delta: text.slice(offset, offset + chunk_size),
      });
    }
    if (!step.interrupted) {
      events.push({ type: 'response.completed', response });
    }
    const stream = events.map((event) => 'data: ' + JSON.stringify(event) + '\n\n').join('');
    return new Response(stream, { headers: { 'content-type': 'text/event-stream' } });
  }
}
