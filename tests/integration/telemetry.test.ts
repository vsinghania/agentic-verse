import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { test } from 'node:test';

import { InMemorySpanExporter } from '@opentelemetry/sdk-trace';

import { Tracing } from '../../src/platform/tracing/tracing.js';
import { launchApi } from '../support/api_process.js';
import { setupControlPlane } from '../support/control_plane.js';

const FIRST_TRACE_ID = '30303030303030303030303030303030';
const SECOND_TRACE_ID = '40404040404040404040404040404040';
const PARENT_ID = '0101010101010101';

test('isolates tenant and W3C trace context and flushes safe spans on compiled shutdown', { timeout: 30_000 }, async (context) => {
  const exporter = new InMemorySpanExporter();
  const tracing = Tracing.start({ service_name: 'test-api', endpoint: undefined }, exporter);
  context.after(() => tracing.close());
  const { request, provision, output, env } = await setupControlPlane(context);
  const alpha = await provision('customer', 'Alpha');
  const beta = await provision('customer', 'Beta');

  await context.test('correlates separate ingress spans and keeps tenant auth explicit under concurrency', async () => {
    await request('/healthz', 200);
    await request('/readyz', 200);
    assert.equal(exporter.getFinishedSpans().length, 0);

    const [first, second] = await Promise.all([
      request('/v1/api-keys?limit=1', 200, {
        api_key: alpha.api_key,
        headers: {
          traceparent: `00-${FIRST_TRACE_ID}-${PARENT_ID}-01`,
          baggage: 'internal-secret=baggage-marker',
          Cookie: 'session=cookie-marker',
        },
      }),
      request('/v1/api-keys?limit=1', 200, {
        api_key: beta.api_key,
        headers: { traceparent: `00-${SECOND_TRACE_ID}-${PARENT_ID}-01` },
      }),
    ]);
    assert.deepEqual(first.items.map((key: { id: string }) => key.id), [alpha.key_id]);
    assert.deepEqual(second.items.map((key: { id: string }) => key.id), [beta.key_id]);

    await request('/v1/api-keys?token=query-marker', 400, {
      api_key: alpha.api_key,
      headers: { traceparent: 'malformed-parent' },
    });
    const spans = exporter.getFinishedSpans();
    assert.equal(spans.length, 3);
    const span_ids = new Set();
    for (const expected of [FIRST_TRACE_ID, SECOND_TRACE_ID]) {
      const span = spans.find((entry) => entry.spanContext().traceId === expected);
      assert.ok(span);
      assert.equal(span.parentSpanContext?.spanId, PARENT_ID);
      assert.equal(span.attributes['http.response.status_code'], 200);
      span_ids.add(span.spanContext().spanId);
      const log = output().trim().split('\n').map((line) => JSON.parse(line))
        .find((entry) => entry.trace_id === expected);
      assert.equal(log?.span_id, span.spanContext().spanId);
      assert.match(log?.request_id ?? '', /^[0-9a-f-]{36}$/);
    }
    assert.equal(span_ids.size, 2);
    const public_data = JSON.stringify(spans.map((span) => ({
      attributes: span.attributes, events: span.events, name: span.name, status: span.status,
    }))) + output();
    assert.doesNotMatch(public_data, /baggage-marker|cookie-marker|query-marker|malformed-parent/);
    assert.ok(!public_data.includes(alpha.api_key) && !public_data.includes(beta.api_key));
  });

  await context.test('compiled ESM starts, validates and exports through an optional local collector', async (subtest) => {
    const payloads: string[] = [];
    const collector = createServer(async (request, response) => {
      const chunks: Buffer[] = [];
      for await (const chunk of request) {
        chunks.push(chunk);
      }
      payloads.push(Buffer.concat(chunks).toString('utf8'));
      response.writeHead(200, { 'Content-Type': 'application/json' }).end('{}');
    });
    subtest.after(async () => {
      await new Promise<void>((resolve) => {
        collector.close(() => resolve());
        collector.closeAllConnections();
      });
    });
    collector.listen(0, '127.0.0.1');
    await once(collector, 'listening');
    const address = collector.address();
    assert.ok(address && typeof address === 'object');
    const api = launchApi(subtest, {
      ...env,
      TEST_BUILT_API: 'true',
      OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: `http://127.0.0.1:${address.port}/v1/traces`,
    });
    const port = await api.waitForListening();
    const response = await fetch(`http://127.0.0.1:${port}/v1/api-keys`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${alpha.api_key}`,
        'Content-Type': 'application/json',
        traceparent: `00-${FIRST_TRACE_ID}-${PARENT_ID}-01`,
      },
      body: JSON.stringify({ label: '  body-marker  ' }),
      signal: AbortSignal.timeout(5000),
    });
    assert.equal(response.status, 201);
    const issued = await response.json();
    assert.equal(issued.label, 'body-marker');
    api.child.kill('SIGTERM');
    assert.deepEqual(await api.exited, { code: 0, signal: null });
    assert.match(api.output(), new RegExp(FIRST_TRACE_ID));
    assert.match(api.output(), /API process stopped/);
    assert.equal(payloads.length, 1);
    assert.match(payloads[0] ?? '', /http\.request\.method/);
    assert.match(payloads[0] ?? '', /"http.response.status_code"/);
    const observed = api.output() + payloads.join('');
    assert.ok(!observed.includes(alpha.api_key) && !observed.includes(issued.api_key));
    assert.doesNotMatch(observed, /body-marker|authorization|stack/);
  });
});
