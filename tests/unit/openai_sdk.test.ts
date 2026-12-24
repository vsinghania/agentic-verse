import assert from 'node:assert/strict';
import { test } from 'node:test';

import { Agent, Runner } from '@openai/agents';

import { OpenAiFixture } from '../support/openai.js';

test('Responses streaming and native delegation expose separate calls and structured results', async () => {
  const fixture = new OpenAiFixture([
    { calls: [{ name: 'child', arguments: '{"input":"look"}', call_id: 'call_one' }] },
    { text: '{"value":1}' },
    { text: 'done' },
  ]);
  const hooks: string[] = [];
  const runner = new Runner({ modelProvider: fixture.provider, tracingDisabled: true });
  const child = new Agent({
    name: 'child',
    model: 'child-model',
    outputType: {
      type: 'json_schema',
      name: 'answer',
      strict: true,
      schema: {
        type: 'object',
        properties: { value: { type: 'integer' } },
        additionalProperties: false,
        required: ['value'],
      },
    },
  });
  const parent = new Agent({
    name: 'parent',
    model: 'parent-model',
    modelSettings: { maxTokens: 128, preserveRawUsage: true, retry: { maxRetries: 0 }, store: false },
    tools: [child.asTool({ toolName: 'child', runConfig: { tracingDisabled: true } })],
  });
  parent.on('agent_start', () => hooks.push('parent.started'));
  parent.on('agent_tool_start', () => hooks.push('tool.started'));
  child.on('agent_start', () => hooks.push('child.started'));
  child.on('agent_end', () => hooks.push('child.ended'));
  parent.on('agent_tool_end', () => hooks.push('tool.ended'));
  parent.on('agent_end', () => hooks.push('parent.ended'));
  const result = await runner.run(parent, 'go', { stream: true, maxTurns: 2, signal: AbortSignal.timeout(5000) });
  const observed: string[] = [];
  for await (const event of result) {
    if (event.type === 'raw_model_stream_event') {
      observed.push(event.data.type);
    }
  }
  await result.completed;
  assert.equal(result.finalOutput, 'done');
  assert.deepEqual(hooks, [
    'parent.started', 'tool.started', 'child.started', 'child.ended', 'tool.ended', 'parent.ended',
  ]);
  assert.deepEqual(fixture.requests.map((request) => request.model), ['parent-model', 'child-model', 'parent-model']);
  assert.equal(fixture.requests[0]?.max_output_tokens, 128);
  assert.equal(fixture.requests[0]?.store, false);
  assert.match(JSON.stringify(fixture.requests[1]?.text), /json_schema/);
  assert.match(JSON.stringify(fixture.requests[2]?.input), /call_one/);
  assert.ok(observed.includes('output_text_delta'));
  assert.equal(result.rawResponses[0]?.rawUsage?.total_tokens, 7);
});
