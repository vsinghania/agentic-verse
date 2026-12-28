import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { syncBuiltinESMExports } from 'node:module';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import timers from 'node:timers/promises';

import { WorkerAuthenticationError, WorkflowSdkError, WorkflowWorker } from 'el-capitan-sdk';

import { AgentRunTaskDefinition } from '../../src/el_capitan/adapters/agent_run_task_definition.js';
import { ElCapitanTenantWorker } from '../../src/el_capitan/adapters/el_capitan_tenant_worker.js';
import type { TenantMapping } from '../../src/el_capitan/el_capitan.types.js';
import { Logging } from '../../src/platform/logging/logger.js';
import type { TenantIdentity } from '../../src/tenant/tenant.types.js';
import { WorkerSupervisor } from '../../src/worker/worker_supervisor.js';
import { CONTENT_HASHES, DEFINITION_IDS, EngineApi } from '../support/engine_api.js';
import { createGate } from '../support/gate.js';

const SESSION_DEFINITION = { definition_version_id: DEFINITION_IDS.v2, content_hash: CONTENT_HASHES.v2 };

async function setup(context: TestContext) {
  const lines: string[] = [];
  Logging.configure('info', { write: (line) => lines.push(line) });
  const engine = await EngineApi.start(context);
  const tenant_id = randomUUID();
  const shutdown = new AbortController();
  context.after(() => shutdown.abort());

  function createWorker(overrides: Partial<TenantMapping> = {}, kind: TenantIdentity['kind'] | null = 'customer') {
    return new ElCapitanTenantWorker(
      engine.createMapping(tenant_id, overrides),
      { async findActiveTenant(id) { return kind ? { tenant_id: id, kind } : undefined; } },
      { async admitExternalRun() { assert.fail('Unexpected admission'); } },
      { async executeRun() { assert.fail('Unexpected execution'); } },
      100,
    );
  }

  return { engine, shutdown, createWorker, output: () => lines.join('') };
}

test('a rejected key verifies every definition again and starts a worker with a new identity', async (context) => {
  const { engine, shutdown, createWorker, output } = await setup(context);
  let attempts = 0;
  engine.onRegister = () => {
    if (++attempts === 2) {
      return { status: 422 };
    }
    return { status: 401 };
  };

  // The second registration fails for another reason, which is fatal.
  await assert.rejects(createWorker({ session_definition: SESSION_DEFINITION }).run(shutdown.signal));
  assert.deepEqual(engine.lookups, ['1', '2', '1', '2']);
  const [first, second, ...others] = engine.registrations;
  assert.ok(first && second);
  assert.deepEqual(others, []);
  assert.match(first.worker_id, /^av-/);
  assert.notEqual(first.worker_id, second.worker_id);
  assert.deepEqual(first.capabilities, second.capabilities);
  assert.equal(first.capabilities.length, 2);
  assert.equal(output().match(/Worker authentication was rejected/g)?.length, 1);
  assert.doesNotMatch(output(), /private-|amqp:/);
});

test('only v1 is verified and registered without a session definition', async (context) => {
  const { engine, shutdown, createWorker } = await setup(context);
  engine.onRegister = () => ({ status: 422 });
  await assert.rejects(createWorker().run(shutdown.signal));
  assert.deepEqual(engine.lookups, ['1']);
  assert.equal(engine.registrations.length, 1);
  assert.equal(engine.registrations[0]?.capabilities.length, 1);
});

test('an authentication failure during verification retries and shutdown cancels the wait', async (context) => {
  const { engine, shutdown, createWorker } = await setup(context);
  const looked_up = createGate();
  engine.onLookup = () => {
    looked_up.resolve();
    return { status: 401 };
  };
  const running = createWorker().run(shutdown.signal);
  await looked_up.promise;
  shutdown.abort();
  await running;
  assert.deepEqual(engine.lookups, ['1']);
  assert.deepEqual(engine.registrations, []);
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

test('a failure after shutdown begins reaches the supervisor and never reconnects', async (context) => {
  const failures = [
    new WorkflowSdkError('The worker assignment lifecycle failed'),
    new WorkerAuthenticationError(),
    // Cancellation of some other operation is not this shutdown.
    new DOMException('Unrelated operation was aborted', 'AbortError'),
  ];
  for (const failure of failures) {
    const { engine, shutdown, createWorker, output } = await setup(context);
    const started = createGate();
    const drained = createGate();
    const run = context.mock.method(WorkflowWorker.prototype, 'run', async () => {
      started.resolve();
      await drained.promise;
      throw failure;
    });
    const running = new WorkerSupervisor([createWorker()]).run(shutdown.signal);
    const rejected = assert.rejects(running, (error) => error === failure);
    await started.promise;
    shutdown.abort();
    drained.resolve();
    await rejected;
    assert.equal(run.mock.callCount(), 1);
    assert.deepEqual(engine.lookups, ['1']);
    assert.doesNotMatch(output(), /Worker authentication was rejected/);
    run.mock.restore();
  }
});

test('an unexpected error from the reconnection wait is fatal even during shutdown', async (context) => {
  const { engine, shutdown, createWorker } = await setup(context);
  engine.onLookup = () => ({ status: 401 });
  const failure = new Error('timer failed');
  const wait = context.mock.method(timers, 'setTimeout', async () => {
    shutdown.abort();
    throw failure;
  });
  syncBuiltinESMExports();
  try {
    await assert.rejects(createWorker().run(shutdown.signal), (error) => error === failure);
  } finally {
    wait.mock.restore();
    syncBuiltinESMExports();
  }
  assert.equal(wait.mock.callCount(), 1);
  assert.deepEqual(engine.lookups, ['1']);
});

test('a mismatched definition or an unavailable mapping is fatal', async (context) => {
  const { engine, shutdown, createWorker } = await setup(context);
  const mismatches: Partial<TenantMapping>[] = [
    { content_hash: '0'.repeat(64) },
    { definition_version_id: 'other-version' },
    { session_definition: { ...SESSION_DEFINITION, content_hash: '0'.repeat(64) } },
  ];
  for (const mismatch of mismatches) {
    await assert.rejects(createWorker(mismatch).run(shutdown.signal), /does not match the configured tenant/);
  }
  engine.lookups.length = 0;
  await assert.rejects(createWorker({ broker_url: undefined }).run(shutdown.signal), /mapping is unavailable/);
  await assert.rejects(createWorker({}, 'platform').run(shutdown.signal), /mapping is unavailable/);
  await assert.rejects(createWorker({}, null).run(shutdown.signal), /mapping is unavailable/);
  assert.deepEqual(engine.lookups, []);
  assert.deepEqual(engine.registrations, []);
});
