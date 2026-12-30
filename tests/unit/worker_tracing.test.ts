import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';

import { SpanStatusCode, trace } from '@opentelemetry/api';
import { InMemorySpanExporter } from '@opentelemetry/sdk-trace';
import { APIError, ElCapitanClient } from 'el-capitan-sdk';
import type { WorkerTask } from 'el-capitan-sdk';

import { AgentRunTaskDefinition } from '../../src/el_capitan/adapters/agent_run_task_definition.js';
import { AgentRunTaskHandler } from '../../src/el_capitan/adapters/agent_run_task_handler.js';
import { MappingSubscriptions } from '../../src/el_capitan/mapping_subscriptions.js';
import { logger, Logging } from '../../src/platform/logging/logger.js';
import { Tracing } from '../../src/platform/tracing/tracing.js';
import { createMapping, MappingSource } from '../support/mappings.js';

test('worker execution finishes correlated spans on success, failure, and cancellation', async (context) => {
  const exporter = new InMemorySpanExporter();
  const tracing = Tracing.start({ service_name: 'test-worker', endpoint: undefined }, exporter);
  context.after(() => tracing.close());
  const lines: string[] = [];
  Logging.configure('info', { write: (line) => lines.push(line) });

  const run_id = randomUUID();
  const tenant_id = randomUUID();
  const signal = new AbortController();
  const result = { run_id, output: 'private-output-marker' };
  const failure = new APIError(503, 'upstream_unavailable', { attempts: 1, outcome_unknown: false });
  failure.message = 'private-error-message-marker';
  const client = ElCapitanClient.create({ endpoint: 'http://127.0.0.1:1', api_key: 'private-key-marker' });
  let fail = false;
  const task: WorkerTask = {
    task_id: 'test-task',
    attempt_id: 'test-attempt',
    definition: AgentRunTaskDefinition.reference,
    definition_version_id: 'test-version',
    correlation_id: 'private-correlation-marker',
    input: { kind: 'existing_run', run_id },
    fencing_token: 1n,
    deadline_at: new Date().toISOString(),
    lease_expires_at: new Date().toISOString(),
    checkpoint_revision: 0n,
    failure_count: 0,
    max_attempts: 3,
    suspension_count: 0,
    max_suspensions: 0,
    async checkpoint() { assert.fail('Unexpected checkpoint'); },
  };
  const mapping = createMapping(tenant_id, { definition_version_id: task.definition_version_id });
  const mapping_source = new MappingSource();
  mapping_source.set(mapping);
  const [subscription] = MappingSubscriptions.list(mapping);
  assert.ok(subscription);
  const handler = new AgentRunTaskHandler(
    mapping,
    subscription,
    'test-worker',
    mapping_source,
    client.tasks,
    { async admitExternalRun() { assert.fail('Unexpected external admission'); } },
    {
      async executeRun() {
        assert.ok(trace.getActiveSpan());
        if (fail) {
          throw failure;
        }
        logger.info('Fixture runtime returned');
        return result;
      },
    },
    new AbortController().signal,
    () => assert.fail('Unexpected retirement'),
  );

  assert.deepEqual(await handler.execute(task, signal.signal), { kind: 'success', output: result });
  fail = true;
  await assert.rejects(handler.execute(task, signal.signal), (error) => error === failure);
  const stopped = new Error('private-cancellation-marker');
  signal.abort(stopped);
  await assert.rejects(handler.execute(task, signal.signal), (error) => error === stopped);

  const spans = exporter.getFinishedSpans();
  assert.deepEqual(spans.map((span) => [span.name, span.status.code]), [
    ['worker.execute', SpanStatusCode.UNSET],
    ['worker.execute', SpanStatusCode.ERROR],
    ['worker.execute', SpanStatusCode.UNSET],
  ]);
  const logs = lines.map((line) => JSON.parse(line));
  assert.equal(logs.length, 2);
  for (const [index, log] of logs.entries()) {
    const span = spans[index];
    assert.ok(span);
    assert.equal(log.trace_id, span.spanContext().traceId);
    assert.equal(log.span_id, span.spanContext().spanId);
  }
  assert.deepEqual(logs[1]?.err, { type: 'APIError', code: 'upstream_unavailable' });
  assert.equal(logs[1]?.outcome, 'retryable_failure');
  const diagnostics = lines.join('') + JSON.stringify(spans.map(({ attributes, events, status }) => ({
    attributes, events, status,
  })));
  assert.doesNotMatch(diagnostics, /private-|stack/);
});
