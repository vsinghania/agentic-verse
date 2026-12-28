import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import type { TestContext } from 'node:test';

import { WorkerAuthenticationError, WorkflowSdkError, WorkflowWorker } from 'el-capitan-sdk';

import { AgentRunTaskDefinition } from '../../src/el_capitan/adapters/agent_run_task_definition.js';
import { ElCapitanTenantWorker } from '../../src/el_capitan/adapters/el_capitan_tenant_worker.js';
import type { ElCapitanMapping } from '../../src/el_capitan/el_capitan.types.js';
import { MappingUnavailableError } from '../../src/el_capitan/mapping_unavailable_error.js';
import { Logging } from '../../src/platform/logging/logger.js';
import { CONTENT_HASHES, DEFINITION_IDS, EngineApi } from '../support/engine_api.js';
import { createGate } from '../support/gate.js';
import { MappingSource } from '../support/mappings.js';

const SESSION_DEFINITION = { definition_version_id: DEFINITION_IDS.v2, content_hash: CONTENT_HASHES.v2 };

async function setup(context: TestContext) {
  const lines: string[] = [];
  Logging.configure('info', { write: (line) => lines.push(line) });
  const engine = await EngineApi.start(context);
  const tenant_id = randomUUID();
  const shutdown = new AbortController();
  context.after(() => shutdown.abort());

  function createWorker(overrides: Partial<ElCapitanMapping> = {}) {
    return new ElCapitanTenantWorker(
      engine.createMapping(tenant_id, overrides),
      new MappingSource(),
      { async admitExternalRun() { assert.fail('Unexpected admission'); } },
      { async executeRun() { assert.fail('Unexpected execution'); } },
      { drain_ms: 100, refresh_ms: 1 },
    );
  }

  return { engine, shutdown, createWorker, output: () => lines.join('') };
}

function isUnavailable(reason: string) {
  return (error: unknown) => error instanceof MappingUnavailableError && error.reason === reason;
}

test('every worker verifies its definitions and registers them under a new identity', async (context) => {
  const { engine, shutdown, createWorker, output } = await setup(context);
  for (let attempt = 0; attempt < 2; attempt++) {
    await assert.rejects(
      createWorker({ session_definition: SESSION_DEFINITION }).run(shutdown.signal),
      isUnavailable('authentication_rejected'),
    );
  }
  assert.deepEqual(engine.lookups, ['1', '2', '1', '2']);
  const [first, second, ...others] = engine.registrations;
  assert.ok(first && second);
  assert.deepEqual(others, []);
  assert.match(first.worker_id, /^av-/);
  assert.notEqual(first.worker_id, second.worker_id);
  assert.deepEqual(first.capabilities, second.capabilities);
  assert.equal(first.capabilities.length, 2);
  assert.doesNotMatch(output(), /private-|amqp:/);
});

test('only v1 is verified and registered without a session definition', async (context) => {
  const { engine, shutdown, createWorker } = await setup(context);
  engine.onRegister = () => ({ status: 422 });
  await assert.rejects(createWorker().run(shutdown.signal), isUnavailable('engine_unavailable'));
  assert.deepEqual(engine.lookups, ['1']);
  assert.equal(engine.registrations.length, 1);
  assert.equal(engine.registrations[0]?.capabilities.length, 1);
});

test('shutdown during verification stops before a worker registers', async (context) => {
  const { engine, shutdown, createWorker } = await setup(context);
  const looked_up = createGate();
  const release = createGate();
  context.after(() => release.resolve());
  engine.onLookup = async () => {
    looked_up.resolve();
    await release.promise;
    return undefined;
  };
  const running = createWorker().run(shutdown.signal);
  await looked_up.promise;
  shutdown.abort();
  await running;
  assert.deepEqual(engine.registrations, []);

  const cancelled = new AbortController();
  const reason = new Error('stopping');
  cancelled.abort(reason);
  await assert.rejects(
    AgentRunTaskDefinition.verifyMapping(engine.client.task_definitions, engine.createMapping(randomUUID()), cancelled.signal),
    (error) => error === reason,
  );
});

test('shutdown during registration completes normally through the SDK worker', async (context) => {
  const { engine, shutdown, createWorker } = await setup(context);
  const registering = createGate();
  const release = createGate();
  context.after(() => release.resolve());
  engine.onRegister = async () => {
    registering.resolve();
    await release.promise;
    return { status: 422 };
  };
  const running = createWorker().run(shutdown.signal);
  await registering.promise;
  shutdown.abort();
  await running;
  assert.equal(engine.registrations.length, 1);
});

test('an unexpected SDK failure stays a defect, even during shutdown', async (context) => {
  const failures = [
    new WorkflowSdkError('The worker assignment lifecycle failed'),
    // Cancellation of some other operation is not this shutdown.
    new DOMException('Unrelated operation was aborted', 'AbortError'),
  ];
  for (const failure of failures) {
    const { shutdown, createWorker } = await setup(context);
    const run = context.mock.method(WorkflowWorker.prototype, 'run', async () => {
      shutdown.abort();
      throw failure;
    });
    await assert.rejects(createWorker().run(shutdown.signal), (error) => error === failure);
    run.mock.restore();
  }
});

test('a rejected key, definition or setting affects only its own tenant', async (context) => {
  const { engine, shutdown, createWorker } = await setup(context);
  const run = context.mock.method(WorkflowWorker.prototype, 'run', async () => { throw new WorkerAuthenticationError(); });
  await assert.rejects(createWorker().run(shutdown.signal), isUnavailable('authentication_rejected'));
  run.mock.restore();

  const mismatches: Partial<ElCapitanMapping>[] = [
    { content_hash: '0'.repeat(64) },
    { definition_version_id: 'other-version' },
    { session_definition: { ...SESSION_DEFINITION, content_hash: '0'.repeat(64) } },
  ];
  for (const mismatch of mismatches) {
    await assert.rejects(createWorker(mismatch).run(shutdown.signal), isUnavailable('definition_mismatch'));
  }
  await assert.rejects(createWorker({ broker_url: 'https://broker' }).run(shutdown.signal), isUnavailable('configuration_rejected'));
  engine.onLookup = () => ({ status: 401 });
  await assert.rejects(createWorker().run(shutdown.signal), isUnavailable('authentication_rejected'));
  engine.onLookup = () => ({ status: 404 });
  await assert.rejects(createWorker().run(shutdown.signal), isUnavailable('engine_unavailable'));
  assert.deepEqual(engine.registrations, []);
});
