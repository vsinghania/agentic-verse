import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import type { TestContext } from 'node:test';

import { ElCapitanSdkError, ElCapitanWorker, WorkerAuthenticationError } from 'el-capitan-sdk';
import type { WorkerTask } from 'el-capitan-sdk';

import { AgentRunTaskDefinition } from '../../src/el_capitan/adapters/agent_run_task_definition.js';
import { ElCapitanTenantWorker } from '../../src/el_capitan/adapters/el_capitan_tenant_worker.js';
import type { ElCapitanMapping } from '../../src/el_capitan/el_capitan.types.js';
import { MappingUnavailableError } from '../../src/el_capitan/mapping_unavailable_error.js';
import { Logging } from '../../src/platform/logging/logger.js';
import { CONTENT_HASHES, DEFINITION_IDS, EngineApi } from '../support/engine_api.js';
import { until } from '../support/el_capitan.js';
import { createGate } from '../support/gate.js';
import { MappingSource } from '../support/mappings.js';

const SHUTDOWN_DRAIN_MS = 100;
const SESSION_DEFINITION = { definition_version_id: DEFINITION_IDS.v2, content_hash: CONTENT_HASHES.v2 };

async function setup(context: TestContext) {
  const lines: string[] = [];
  Logging.configure('info', { write: (line) => lines.push(line) });
  const engine = await EngineApi.start(context);
  const tenant_id = randomUUID();
  const shutdown = new AbortController();
  const retirement = new AbortController();
  context.after(() => shutdown.abort());

  const source = new MappingSource();
  const executions: { signal: AbortSignal; finish: () => void }[] = [];

  function createWorker(overrides: Partial<ElCapitanMapping> = {}) {
    const mapping = engine.createMapping(tenant_id, overrides);
    source.set(mapping);
    return new ElCapitanTenantWorker(
      mapping,
      mapping.credentials,
      source,
      { async admitExternalRun() { assert.fail('Unexpected admission'); } },
      {
        async executeRun(_tenant, run_id, _source, _attempt, signal) {
          const finished = createGate();
          const abort = () => finished.resolve();
          signal.addEventListener('abort', abort, { once: true });
          executions.push({ signal, finish: finished.resolve });
          await finished.promise;
          signal.throwIfAborted();
          return { run_id, output: 'done' };
        },
      },
      SHUTDOWN_DRAIN_MS,
    );
  }

  return { tenant_id, engine, source, executions, shutdown, retirement, createWorker, output: () => lines.join('') };
}

function isUnavailable(reason: string) {
  return (error: unknown) => error instanceof MappingUnavailableError && error.reason === reason;
}

test('every worker verifies its definitions and registers them under a new identity', async (context) => {
  const { engine, shutdown, retirement, createWorker, output } = await setup(context);
  for (let attempt = 0; attempt < 2; attempt++) {
    await assert.rejects(
      createWorker({ session_definition: SESSION_DEFINITION }).run(shutdown.signal, retirement.signal),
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
  const { engine, shutdown, retirement, createWorker } = await setup(context);
  engine.onRegister = () => ({ status: 422 });
  await assert.rejects(createWorker().run(shutdown.signal, retirement.signal), isUnavailable('engine_unavailable'));
  assert.deepEqual(engine.lookups, ['1']);
  assert.equal(engine.registrations.length, 1);
  assert.equal(engine.registrations[0]?.capabilities.length, 1);
});

test('the SDK worker gets the setting unchanged and one handler for each pinned definition', async (context) => {
  const { shutdown, retirement, createWorker } = await setup(context);
  const created: unknown[] = [];
  context.mock.method(ElCapitanWorker, 'create', (options: Parameters<typeof ElCapitanWorker.create>[0]) => {
    assert.equal(Object.hasOwn(options, 'concurrency'), false);
    created.push({
      slots: options.concurrency_per_subscription,
      handlers: options.handlers.map(({ definition, expected_content_hash }) => [definition, expected_content_hash]),
    });
    return { async run() {} };
  });
  await createWorker({ concurrency_per_subscription: 4 }).run(shutdown.signal, retirement.signal);
  await createWorker({ concurrency_per_subscription: 4, session_definition: SESSION_DEFINITION })
    .run(shutdown.signal, retirement.signal);

  const v1 = [AgentRunTaskDefinition.reference, CONTENT_HASHES.v1];
  const v2 = [AgentRunTaskDefinition.session_reference, CONTENT_HASHES.v2];
  assert.deepEqual(created, [{ slots: 4, handlers: [v1] }, { slots: 4, handlers: [v1, v2] }]);
});

test('shutdown during verification stops before a worker registers', async (context) => {
  const { engine, shutdown, retirement, createWorker } = await setup(context);
  const looked_up = createGate();
  const release = createGate();
  context.after(() => release.resolve());
  engine.onLookup = async () => {
    looked_up.resolve();
    await release.promise;
    return undefined;
  };
  const running = createWorker().run(shutdown.signal, retirement.signal);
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
  const { engine, shutdown, retirement, createWorker } = await setup(context);
  const registering = createGate();
  const release = createGate();
  context.after(() => release.resolve());
  engine.onRegister = async () => {
    registering.resolve();
    await release.promise;
    return { status: 422 };
  };
  const running = createWorker().run(shutdown.signal, retirement.signal);
  await registering.promise;
  shutdown.abort();
  await running;
  assert.equal(engine.registrations.length, 1);
});

test('an unexpected SDK failure stays a defect, even during shutdown', async (context) => {
  const failures = [
    new ElCapitanSdkError('The worker assignment lifecycle failed'),
    // Cancellation of some other operation is not this shutdown.
    new DOMException('Unrelated operation was aborted', 'AbortError'),
  ];
  for (const failure of failures) {
    const { shutdown, retirement, createWorker } = await setup(context);
    const run = context.mock.method(ElCapitanWorker.prototype, 'run', async () => {
      shutdown.abort();
      throw failure;
    });
    await assert.rejects(createWorker().run(shutdown.signal, retirement.signal), (error) => error === failure);
    run.mock.restore();
  }
});

test('a rejected key, definition or setting affects only its own tenant', async (context) => {
  const { engine, shutdown, retirement, createWorker } = await setup(context);
  const run = context.mock.method(ElCapitanWorker.prototype, 'run', async () => { throw new WorkerAuthenticationError(); });
  await assert.rejects(createWorker().run(shutdown.signal, retirement.signal), isUnavailable('authentication_rejected'));
  run.mock.restore();

  const mismatches: Partial<ElCapitanMapping>[] = [
    { content_hash: '0'.repeat(64) },
    { definition_version_id: 'other-version' },
    { session_definition: { ...SESSION_DEFINITION, content_hash: '0'.repeat(64) } },
  ];
  for (const mismatch of mismatches) {
    await assert.rejects(createWorker(mismatch).run(shutdown.signal, retirement.signal), isUnavailable('definition_mismatch'));
  }
  await assert.rejects(createWorker({ broker_url: 'https://broker' }).run(shutdown.signal, retirement.signal), isUnavailable('configuration_rejected'));
  engine.onLookup = () => ({ status: 401 });
  await assert.rejects(createWorker().run(shutdown.signal, retirement.signal), isUnavailable('authentication_rejected'));
  engine.onLookup = () => ({ status: 404 });
  await assert.rejects(createWorker().run(shutdown.signal, retirement.signal), isUnavailable('engine_unavailable'));
  assert.deepEqual(engine.registrations, []);
});

test('retirement lets assigned work finish and only process shutdown limits it', async (context) => {
  const { tenant_id, engine, source, executions, shutdown, retirement, createWorker } = await setup(context);
  const intake: AbortSignal[] = [];
  const outcomes: Promise<unknown>[] = [];
  // Stands in for the SDK's intake loop. The real transport suite covers delivery, leases and settlement.
  context.mock.method(ElCapitanWorker, 'create', (options: Parameters<typeof ElCapitanWorker.create>[0]) => ({
    async run(intake_signal: AbortSignal) {
      intake.push(intake_signal);
      const task = {
        definition: AgentRunTaskDefinition.reference,
        definition_version_id: DEFINITION_IDS.v1,
        task_id: 'task',
        attempt_id: 'attempt',
        fencing_token: 1n,
        input: { kind: 'existing_run', run_id: randomUUID() },
      } as unknown as WorkerTask;
      const outcome = options.handlers[0]?.execute(task, new AbortController().signal);
      outcomes.push(Promise.resolve(outcome));
      await Promise.allSettled(outcomes);
    },
  }));
  async function waitForExecution(index: number) {
    await until(async () => executions[index], Boolean, 5000);
    const execution = executions[index];
    assert.ok(execution);
    return execution;
  }

  const retired = createWorker().run(shutdown.signal, retirement.signal);
  const first = await waitForExecution(0);
  context.mock.timers.enable({ apis: ['setTimeout'] });
  retirement.abort();
  assert.equal(intake[0]?.aborted, true);
  context.mock.timers.tick(SHUTDOWN_DRAIN_MS * 1000);
  assert.equal(first.signal.aborted, false);
  first.finish();
  await retired;
  assert.equal((await outcomes[0] as { kind: string }).kind, 'success');
  context.mock.timers.reset();

  // A claim that finds its mapping disabled stops intake by itself and still runs. Shutdown then limits it.
  const worker = createWorker();
  source.set(engine.createMapping(tenant_id, { revision: 2n }), false);
  const stopping = worker.run(shutdown.signal, new AbortController().signal);
  const second = await waitForExecution(1);
  assert.equal(intake[1]?.aborted, true);
  context.mock.timers.enable({ apis: ['setTimeout'] });
  shutdown.abort();
  context.mock.timers.tick(SHUTDOWN_DRAIN_MS - 1);
  assert.equal(second.signal.aborted, false);
  context.mock.timers.tick(1);
  assert.equal(second.signal.aborted, true);
  await stopping;
  await assert.rejects(outcomes[1] as Promise<unknown>);
});
